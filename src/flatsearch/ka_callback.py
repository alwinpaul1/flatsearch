import sys
from urllib.parse import urlsplit

from . import ka_account, ka_handler


def main() -> None:
    address = sys.stdin.read(ka_handler.MAX_CALLBACK_CHARS + 1)
    sys.exit(0 if ka_handler.deliver(address, urlsplit(ka_account.redirect_uri()).scheme) else 1)


if __name__ == "__main__":
    main()
