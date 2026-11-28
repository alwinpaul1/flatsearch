import argparse
import getpass
import sys
import webbrowser
from pathlib import Path

from . import ka_account, ka_handler, vault, wgg_account
from .web import SiteError

SITES = {wgg_account.NAME: wgg_account, ka_account.NAME: ka_account}
MAX_CODE_TRIES = 3
HELPER_WAIT_SECONDS = 300


def secret(label: str) -> str:
    return getpass.getpass(f"{label} (hidden): ").strip()


def login_wggesucht() -> int:
    print("Log in to WG-Gesucht. The password goes to wg-gesucht.de only and is not stored anywhere.")
    email = input("E-mail or user name: ").strip()
    password = secret("Password")
    if not email or not password:
        print("Nothing entered; stopped.")
        return 2
    account = wgg_account.Account()
    try:
        account.login(email, password)
    except wgg_account.TwoFactorRequired as step:
        step_token = step.token
        for attempt in range(MAX_CODE_TRIES):
            code = input("WG-Gesucht sent a code. Code: ").strip().replace(" ", "")
            try:
                account.verify(step_token, code)
                break
            except wgg_account.TwoFactorRequired as again:
                step_token = again.token or step_token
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


def import_wggesucht() -> int:
    account = wgg_account.Account()
    export = input("Path to a cookie export of www.wg-gesucht.de (EditThisCookie JSON), or Enter to paste tokens: ").strip()
    if export:
        try:
            text = Path(export).expanduser().read_text(encoding="utf-8")
        except OSError as exc:
            raise SiteError(f"Could not read {export}: {exc.strerror}.") from None
        account.import_cookies(text)
        print(f"Stored the website session of user {account.user_id} in the system keychain.")
        return 0
    print("Paste the values of a WG-Gesucht session you signed in to yourself. Nothing is shown or logged.")
    client_id = input(f"Client id [{wgg_account.WEB_CLIENT_ID}]: ").strip() or wgg_account.WEB_CLIENT_ID
    account.import_tokens(secret("Access token (cookie X-Access-Token)"), secret("Refresh token (cookie X-Refresh-Token)"),
                          secret("Dev ref no (cookie X-Dev-Ref-No)"), input("User id (request header X-User-Id): ").strip(),
                          client_id)
    account.refresh()
    print(f"Stored and renewed the session of user {account.user_id} in the system keychain.")
    return 0


def login_kleinanzeigen() -> int:
    account = ka_account.Account()
    url = ka_account.begin_login()
    helper = False
    try:
        if not ka_handler.installed():
            ka_handler.install(ka_account.scheme())
        ka_handler.take()
        helper = True
    except ka_handler.HandlerUnavailable as exc:
        print(f"The login helper is not available ({exc}); the address has to be pasted by hand.")
    print("Sign in to Kleinanzeigen in the browser window that opens. If none opens, open this address yourself:")
    print(f"   {url}")
    webbrowser.open(url)
    address = None
    if helper:
        print(f"Waiting up to {HELPER_WAIT_SECONDS // 60} minutes for the sign-in to finish...")
        address = ka_handler.wait(HELPER_WAIT_SECONDS)
    if not address:
        print("After signing in, the browser cannot open the last address, which starts with ka-login://")
        print("Copy that whole address from the address bar or from DevTools > Network and paste it here.")
        address = secret("ka-login:// address")
    ka_account.finish_login(address, account)
    print(f"Logged in as user {account.user_id}. The session is stored in the system keychain.")
    return 0


def setup() -> int:
    try:
        print(f"Login helper installed: {ka_handler.install(ka_account.scheme())}")
    except ka_handler.HandlerUnavailable as exc:
        print(f"Login helper not installed: {exc}")
        return 1
    return 0


def import_kleinanzeigen() -> int:
    print("Paste the tokens of a Kleinanzeigen session you signed in to yourself. Nothing is shown or logged.")
    print("Leave a value empty when you do not have it; a refresh token or an access token is needed.")
    account = ka_account.Account()
    account.import_tokens(secret("Refresh token"), secret("Access token"), input("User id (optional): ").strip())
    print(f"Stored the session of user {account.user_id} in the system keychain.")
    return 0


ACTIONS = {("login", "wggesucht"): login_wggesucht, ("import", "wggesucht"): import_wggesucht,
           ("login", "kleinanzeigen"): login_kleinanzeigen, ("import", "kleinanzeigen"): import_kleinanzeigen}


def main() -> None:
    parser = argparse.ArgumentParser(prog="flatsearch-account",
                                     description="Store a session of your own account for the flatsearch message tools.")
    parser.add_argument("command", choices=("login", "import", "logout", "status", "setup", "remove-helper"))
    parser.add_argument("site", choices=tuple(SITES), nargs="?")
    args = parser.parse_args()
    try:
        if args.command == "status":
            for name in ([args.site] if args.site else SITES):
                account = SITES[name].Account()
                print(f"{name}: " + (f"user {account.user_id}, stored {account.state.get('saved_at')}"
                                     if account.logged_in else "no session stored"))
            return
        if args.command == "setup":
            sys.exit(setup())
        if args.command == "remove-helper":
            print("Login helper removed." if ka_handler.uninstall() else "No login helper was installed.")
            return
        if not args.site:
            parser.error("name the site: wggesucht or kleinanzeigen")
        if args.command == "logout":
            print("Stored session deleted." if SITES[args.site].Account().logout() else "No stored session.")
            return
        sys.exit(ACTIONS[(args.command, args.site)]())
    except (SiteError, vault.VaultError) as exc:
        print(f"Failed: {exc}")
        sys.exit(1)
    except (KeyboardInterrupt, EOFError):
        print("\nStopped.")
        sys.exit(130)
