from contextvars import ContextVar

LOCAL_OWNER = "local"
current_owner: ContextVar[str] = ContextVar("flatsearch_owner", default=LOCAL_OWNER)
