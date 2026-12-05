import argparse
import getpass
import os
import sys
from app.db import SessionLocal, init_db
from app.db_schema import DatabaseStartupError
from app.config import PASSWORD_VERIFICATION_MAX_LENGTH, settings
from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError
from app.models import Administrator, AdminLoginSession, User, LoginSession
from app.services.accounts import (
    AccountError, SYSTEM_ADMIN_PASSWORD_MIN_LENGTH, hasher, lock_account, username_for_new_account,
    validate_password, validate_system_admin_password,
)


def main():
    parser=argparse.ArgumentParser(description='ClassBridge private administrator setup')
    commands=parser.add_subparsers(dest='command',required=True)
    create=commands.add_parser('create-admin');create.add_argument('--username',default='admin');create.add_argument('--reset-password',action='store_true')
    system = commands.add_parser('create-system-admin')
    system.add_argument('--username', required=True)
    system.add_argument('--reset-password', action='store_true')
    commands.add_parser('init-db')
    args=parser.parse_args()
    if args.command=='init-db':
        initialize_database()
        print('Database schema is ready.')
        return
    if args.command == 'create-system-admin':
        create_system_admin(args.username, args.reset_password)
        return
    password=os.environ.get('CLASSBRIDGE_ADMIN_PASSWORD')
    if not password:
        password=getpass.getpass(
            f'Business account password ({settings.password_min_length}–{settings.password_max_length} characters): ')
        if password!=getpass.getpass('Confirm password: '):raise SystemExit('Passwords do not match')
    try:
        validate_password(password)
    except AccountError as exc:
        raise SystemExit(str(exc)) from None
    initialize_database()
    with SessionLocal() as db:
        existing=db.query(User).filter_by(username=args.username).first()
        if existing and not args.reset_password:raise SystemExit('Account already exists. Use --reset-password explicitly.')
        if existing:
            if not lock_account(db, existing.id, statuses=('active', 'disabled')):
                raise SystemExit('Account is marked for deletion.')
            existing.password_hash=hasher.hash(password)
            db.query(LoginSession).filter_by(user_id=existing.id).delete()
        else:db.add(User(username=args.username,password_hash=hasher.hash(password)))
        db.commit()
    print(f'Business account {args.username} is ready.')


def create_system_admin(username, reset):
    try:
        username = username_for_new_account(username)
        if not sys.stdin.isatty():
            raise SystemExit('System administrator passwords require an interactive terminal.')
        password = getpass.getpass(
            f'System administrator password ({SYSTEM_ADMIN_PASSWORD_MIN_LENGTH}–{PASSWORD_VERIFICATION_MAX_LENGTH} characters): ')
        if password != getpass.getpass('Confirm password: '):
            raise SystemExit('Passwords do not match')
        validate_system_admin_password(password)
    except AccountError as exc:
        raise SystemExit(str(exc)) from None
    initialize_database()
    encoded = hasher.hash(password)
    with SessionLocal() as db:
        administrator_id = db.scalar(select(Administrator.id).where(Administrator.username == username))
        if administrator_id:
            if not reset:
                raise SystemExit('System administrator exists. Use --reset-password explicitly.')
            db.execute(update(Administrator).where(Administrator.id == administrator_id).values(password_hash=encoded))
            db.execute(delete(AdminLoginSession).where(AdminLoginSession.administrator_id == administrator_id))
        elif reset:
            raise SystemExit('System administrator does not exist.')
        else:
            db.add(Administrator(username=username, password_hash=encoded))
        try:
            db.commit()
        except IntegrityError:
            raise SystemExit('Could not save the system administrator.') from None
    print(f'System administrator {username} is ready.')


def initialize_database():
    try:
        init_db()
    except DatabaseStartupError as exc:
        raise SystemExit(str(exc)) from None


if __name__=='__main__':main()
