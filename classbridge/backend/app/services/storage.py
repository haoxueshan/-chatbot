"""Private object storage; signed access is narrowly scoped and expires."""
from __future__ import annotations

from pathlib import Path, PurePosixPath
from typing import Protocol
import shutil
from urllib.parse import quote

from itsdangerous import URLSafeTimedSerializer

from app.config import settings


class Storage(Protocol):
    def put(self, key: str, data: bytes) -> None: ...
    def put_file(self, key: str, source: Path) -> None: ...
    def read(self, key: str) -> bytes: ...
    def delete(self, key: str) -> None: ...
    def exists(self, key: str) -> bool: ...
    def signed_url(self, key: str, ttl: int = 900) -> str: ...


def delete_audio_files(asset):
    """Remove both published audio and a retained temporary file after save failure."""
    get_storage().delete(asset.storage_key)
    delete_temporary_audio(asset.stream_id)


def delete_temporary_audio(stream_id):
    temporary_audio_path(stream_id).unlink(missing_ok=True)


def temporary_audio_path(stream_id):
    root=(Path(settings.data_dir)/'audio-temp').resolve()
    temporary=(root/(stream_id+'.wav')).resolve()
    if temporary.parent != root:
        raise ValueError('无效的临时录音路径')
    return temporary


def cleanup_session_files(payload, *, verify=False):
    store = get_storage()
    for key in payload['keys']:
        store.delete(key)
    for stream_id in payload['streams']:
        delete_temporary_audio(stream_id)
    if verify and (any(store.exists(key) for key in payload['keys'])
                   or any(temporary_audio_path(stream_id).exists() for stream_id in payload['streams'])):
        raise OSError('已知对象清理后仍存在')


def validate_key(key: str):
    if not key or "\\" in key or PurePosixPath(key).is_absolute() or ".." in PurePosixPath(key).parts:
        raise ValueError("无效的存储路径")
    return key


def signer():
    return URLSafeTimedSerializer(settings.secret_key, salt="classbridge-private-object-v1")


class LocalStorage:
    def __init__(self, root=None):
        self.root = Path(root or settings.data_dir).resolve() / "objects"
        self.root.mkdir(parents=True, exist_ok=True)

    def path(self, key):
        path = (self.root / validate_key(key)).resolve()
        if not path.is_relative_to(self.root):
            raise ValueError("存储路径越界")
        return path

    def put(self, key, data):
        path = self.path(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(path.suffix + ".tmp")
        temporary.write_bytes(data)
        temporary.replace(path)

    def read(self, key):
        return self.path(key).read_bytes()

    def put_file(self, key, source):
        path=self.path(key);path.parent.mkdir(parents=True,exist_ok=True)
        temporary=path.with_suffix(path.suffix+'.tmp')
        with Path(source).open('rb') as reader,temporary.open('wb') as writer:
            shutil.copyfileobj(reader,writer,length=65536)
        temporary.replace(path)

    def delete(self, key):
        path = self.path(key)
        path.unlink(missing_ok=True)
        self.path(key + '.tmp').unlink(missing_ok=True)

    def exists(self, key):
        return self.path(key).exists() or self.path(key + '.tmp').exists()

    def signed_url(self, key, ttl=900):
        validate_key(key)
        token = signer().dumps({"key": key, "ttl": max(30, min(ttl, 3600))})
        return settings.public_base_url.rstrip("/") + "/api/storage/signed?token=" + quote(token)


class S3Storage:
    def __init__(self):
        import boto3
        self.client = boto3.client("s3", endpoint_url=settings.s3_endpoint_url or None, region_name=settings.s3_region, aws_access_key_id=settings.s3_access_key_id or None, aws_secret_access_key=settings.s3_secret_access_key or None)
        self.bucket = settings.s3_bucket
        if not self.bucket:
            raise ValueError("S3_BUCKET 未配置")

    def put(self, key, data):
        self.client.put_object(Bucket=self.bucket, Key=validate_key(key), Body=data)

    def put_file(self, key, source):
        with Path(source).open('rb') as reader:self.put(key,reader)

    def read(self, key):
        return self.client.get_object(Bucket=self.bucket, Key=validate_key(key))["Body"].read()

    def delete(self, key):
        self.client.delete_object(Bucket=self.bucket, Key=validate_key(key))

    def exists(self, key):
        from botocore.exceptions import ClientError
        try:
            self.client.head_object(Bucket=self.bucket, Key=validate_key(key))
        except ClientError as exc:
            if exc.response['ResponseMetadata']['HTTPStatusCode'] == 404:
                return False
            raise
        return True

    def signed_url(self, key, ttl=900):
        return self.client.generate_presigned_url("get_object", Params={"Bucket": self.bucket, "Key": validate_key(key)}, ExpiresIn=max(30, min(ttl, 3600)))


class OSSStorage:
    """Native OSS protocol; no assumption that an OSS endpoint implements S3."""
    def __init__(self):
        import oss2
        if not settings.oss_endpoint or not settings.oss_bucket:
            raise ValueError("OSS_ENDPOINT / OSS_BUCKET 未配置")
        if not settings.oss_endpoint.startswith("https://"):
            raise ValueError("OSS_ENDPOINT 必须使用 HTTPS")
        auth = oss2.AuthV4(settings.oss_access_key_id, settings.oss_access_key_secret)
        self.bucket = oss2.Bucket(auth, settings.oss_endpoint, settings.oss_bucket, region=settings.oss_region)

    def put(self, key, data):
        self.bucket.put_object(validate_key(key), data)

    def put_file(self, key, source):
        with Path(source).open('rb') as reader:self.put(key,reader)

    def read(self, key):
        return self.bucket.get_object(validate_key(key)).read()

    def delete(self, key):
        self.bucket.delete_object(validate_key(key))

    def exists(self, key):
        return self.bucket.object_exists(validate_key(key))

    def signed_url(self, key, ttl=900):
        return self.bucket.sign_url("GET", validate_key(key), max(30, min(ttl, 3600)), slash_safe=True)


def get_storage() -> Storage:
    if settings.storage_backend == "oss":
        return OSSStorage()
    if settings.storage_backend == "s3":
        return S3Storage()
    if settings.storage_backend != "local":
        raise ValueError("STORAGE_BACKEND 仅支持 local、s3、oss")
    return LocalStorage()
