import argparse
import getpass
import sys

from . import guide, vault, wgg_account
from .web import SiteError

SUPPORTED = (wgg_account.NAME,)
MAX_CODE_TRIES = 3


def _login() -> int:
    print("Log in to WG-Gesucht. The password goes to wg-gesucht.de only and is not stored anywhere.")
    email = input("E-mail or user name: ").strip()
    password = getpass.getpass("Password (hidden): ")
    if not email or not password:
        print("Nothing entered; stopped.")
        return 2
    account = wgg_account.Account()
    try:
        account.login(email, password)
    except wgg_account.TwoFactorRequired as step:
        token = step.token
        for attempt in range(MAX_CODE_TRIES):
            code = input("WG-Gesucht sent a code by e-mail. Code: ").strip().replace(" ", "")
            try:
                account.verify(token, code)
                break
            except wgg_account.TwoFactorRequired as again:
                token = again.token or token
            except SiteError as exc:
                if attempt == MAX_CODE_TRIES - 1:
                    raise
                print(exc)
        else:
            print("The code was not accepted; stopped.")
            return 1
    finally:
        del password
    print(f"Logged in as user {account.user_id}. The session is stored in the system keychain.")
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(prog="flatsearch-account",
                                     description="Log in to your own account for the flatsearch message tools.")
    parser.add_argument("command", choices=("login", "logout", "status"))
    parser.add_argument("site", choices=("wggesucht", "kleinanzeigen"), nargs="?", default="wggesucht")
    args = parser.parse_args()
    if args.site not in SUPPORTED:
        print(guide.KLEINANZEIGEN_ACCOUNT)
        sys.exit(2)
    try:
        if args.command == "login":
            sys.exit(_login())
        account = wgg_account.Account()
        if args.command == "logout":
            print("Stored session deleted." if account.logout() else "No stored session.")
        else:
            print(f"Logged in as user {account.user_id}, stored {account.state.get('saved_at')}."
                  if account.logged_in else "Not logged in.")
    except (SiteError, vault.VaultError) as exc:
        print(f"Failed: {exc}")
        sys.exit(1)
    except (KeyboardInterrupt, EOFError):
        print("\nStopped.")
        sys.exit(130)
