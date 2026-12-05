import secrets
from datetime import timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session as DBSession

from app.config import PASSWORD_VERIFICATION_MAX_LENGTH, settings
from app.db import get_db
from app.models import LoginSession, User, now
from app.services.accounts import (
    AccountError, DUMMY_HASH, USERNAME_MAX, USERNAME_MIN,
    RegistrationService, hasher, lock_account, revoke_sessions, token_hash, utc, validate_password, verify_password,
)

router = APIRouter(prefix='/api/auth', tags=['Authentication'])
COOKIE_NAME = 'classbridge_session'


def auth_error(status, code, message):
    return HTTPException(status, detail={'code': code, 'message': message})


def authenticate_cookie(db, token):
    if not token:
        return None
    return db.scalar(select(User).join(LoginSession, LoginSession.user_id == User.id).where(
        LoginSession.token_hash == token_hash(token), LoginSession.expires_at > now(), User.status == 'active'))


def account_user(request: Request, db: DBSession = Depends(get_db)):
    user = authenticate_cookie(db, request.cookies.get(COOKIE_NAME))
    if not user:
        raise auth_error(401, 'authentication_required', '请先登录')
    return user


def current_user(user: User = Depends(account_user)):
    if user.must_change_password:
        raise auth_error(403, 'password_change_required', '请先修改临时密码')
    return user


def public_user(user):
    return {'id': user.id, 'username': user.username, 'status': user.status,
            'must_change_password': user.must_change_password,
            'created_at': utc(user.created_at).isoformat(),
            'last_login_at': utc(user.last_login_at).isoformat() if user.last_login_at else None}


class AuthBody(BaseModel):
    model_config = ConfigDict(strict=True, extra='forbid', hide_input_in_errors=True)


ExistingPassword = Annotated[str, Field(min_length=1, max_length=PASSWORD_VERIFICATION_MAX_LENGTH, repr=False)]
NewPassword = Annotated[str, Field(
    min_length=settings.password_min_length, max_length=settings.password_max_length, repr=False,
)]


class LoginBody(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True)
    username: Annotated[str, Field(min_length=1, max_length=100)]
    password: ExistingPassword


class RegisterBody(AuthBody):
    username: Annotated[str, Field(min_length=1, max_length=100)]
    password: NewPassword


class ChangePasswordBody(AuthBody):
    current_password: ExistingPassword
    new_password: NewPassword


@router.get('/registration-policy')
def registration_policy():
    return {'enabled': settings.registration_enabled, 'username_min_length': USERNAME_MIN,
            'username_max_length': USERNAME_MAX, 'password_min_length': settings.password_min_length,
            'password_max_length': settings.password_max_length}


@router.post('/register', status_code=201)
def register(body: RegisterBody, db: DBSession = Depends(get_db)):
    if not settings.registration_enabled:
        raise auth_error(403, 'registration_disabled', '注册未开放')
    try:
        return public_user(RegistrationService().register(db, body.username, body.password))
    except AccountError as exc:
        raise auth_error(exc.status, exc.code, str(exc)) from None


@router.post('/login')
def login(body: LoginBody, response: Response, db: DBSession = Depends(get_db)):
    user = db.scalar(select(User).where(User.username == body.username))
    previous_hash = user.password_hash if user else DUMMY_HASH
    if not verify_password(previous_hash, body.password) or not user or not lock_account(
        db, user.id, hash_matches=previous_hash
    ):
        raise auth_error(401, 'invalid_credentials', '用户名或密码错误')
    db.refresh(user)
    token = secrets.token_urlsafe(48)
    user.last_login_at = now()
    db.add(LoginSession(user_id=user.id, token_hash=token_hash(token), expires_at=now() + timedelta(days=7)))
    db.commit()
    response.set_cookie(COOKIE_NAME, token, httponly=True, secure=settings.cookie_secure,
                        samesite='strict', max_age=604800, path='/')
    return public_user(user)


@router.get('/me')
def me(user: User = Depends(account_user)):
    return public_user(user)


@router.post('/change-password')
def change_password(body: ChangePasswordBody, request: Request, response: Response,
                    user: User = Depends(account_user), db: DBSession = Depends(get_db)):
    previous_hash = user.password_hash
    if not verify_password(previous_hash, body.current_password):
        raise auth_error(400, 'invalid_current_password', '当前密码错误')
    if body.current_password == body.new_password:
        raise auth_error(400, 'password_unchanged', '新密码须与旧密码不同')
    try:
        validate_password(body.new_password)
    except AccountError as exc:
        raise auth_error(exc.status, exc.code, str(exc)) from None
    encoded = hasher.hash(body.new_password)
    if not lock_account(db, user.id, hash_matches=previous_hash) or not authenticate_cookie(db, request.cookies.get(COOKIE_NAME)):
        raise auth_error(401, 'authentication_required', '请先登录')
    user.password_hash = encoded
    user.must_change_password = False
    revoke_sessions(db, user.id)
    db.commit()
    clear_cookie(response)
    return {'ok': True}


def clear_cookie(response):
    response.delete_cookie(COOKIE_NAME, path='/', secure=settings.cookie_secure, httponly=True, samesite='strict')


@router.post('/logout')
def logout(request: Request, response: Response, db: DBSession = Depends(get_db)):
    token = request.cookies.get(COOKIE_NAME)
    if token:
        db.query(LoginSession).filter_by(token_hash=token_hash(token)).delete()
        db.commit()
    clear_cookie(response)
    return {'ok': True}
