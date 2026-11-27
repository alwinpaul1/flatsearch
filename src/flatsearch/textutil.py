import html
import re

MONTHS = {
    "januar": 1, "februar": 2, "märz": 3, "maerz": 3, "april": 4, "mai": 5, "juni": 6, "juli": 7,
    "august": 8, "september": 9, "oktober": 10, "november": 11, "dezember": 12,
    "january": 1, "february": 2, "march": 3, "may": 5, "june": 6, "july": 7, "october": 10, "december": 12,
}


def strip_tags(fragment: str) -> str:
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", fragment))).strip()


def euro(value: str | None) -> int | None:
    m = re.search(r"\d[\d.]*", value or "")
    return int(m.group(0).replace(".", "")) if m else None


def number(value: str | None) -> float | None:
    m = re.search(r"\d+(?:[.,]\d+)?", value or "")
    return float(m.group(0).replace(",", ".")) if m else None


def iso_date(value: str | None) -> str | None:
    m = re.search(r"(\d{1,2})\.(\d{1,2})\.(\d{4})", value or "")
    return f"{m.group(3)}-{int(m.group(2)):02d}-{int(m.group(1)):02d}" if m else None


def iso_month(value: str | None) -> str | None:
    m = re.search(r"([A-Za-zäÄ]+)\s+(\d{4})", value or "")
    if not m or m.group(1).lower() not in MONTHS:
        return None
    return f"{m.group(2)}-{MONTHS[m.group(1).lower()]:02d}"


def iso_date_or_month(value: str | None) -> str | None:
    return iso_date(value) or iso_month(value) or (value.strip() if value and value.strip() else None)


HIDDEN_CHARACTERS = re.compile(
    "[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f​‎‏‪-‮⁠-⁤⁦-⁯﻿"
    "\U000e0000-\U000e007f]")


def visible(text: str) -> str:
    return HIDDEN_CHARACTERS.sub("", text)
