import subprocess
import sys

GIVE_UP_SECONDS = 300
OSASCRIPT = "/usr/bin/osascript"
SCRIPT = '''on run argv
	set shown to display dialog (item 2 of argv) with title (item 1 of argv) default answer "" buttons {"Cancel", "OK"} default button "OK" cancel button "Cancel" giving up after %d%s
	if gave up of shown then error number -128
	return text returned of shown
end run'''


class PromptUnavailable(Exception):
    pass


def ask(title: str, text: str, hidden: bool = True) -> str | None:
    if sys.platform != "darwin":
        raise PromptUnavailable("Dialogs are available on macOS only.")
    script = SCRIPT % (GIVE_UP_SECONDS, " with hidden answer" if hidden else "")
    try:
        done = subprocess.run([OSASCRIPT, "-e", script, title, text], capture_output=True, text=True,
                              timeout=GIVE_UP_SECONDS + 30, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise PromptUnavailable(f"The dialog could not be shown ({type(exc).__name__}).") from exc
    if done.returncode != 0:
        if "-128" in done.stderr:
            return None
        raise PromptUnavailable("The dialog could not be shown.")
    return done.stdout.removesuffix("\n")
