"""One-sentence descriptions of failed HTTP requests, for the web UI and the sync history."""
from http.client import responses

import requests

DNS_MARKERS = ("Name or service not known", "getaddrinfo", "NameResolutionError", "Failed to resolve")


def describe_request_error(error: requests.RequestException, subject: str, url: str) -> str:
    """"<cause>: <subject> <what>." """
    if isinstance(error, requests.HTTPError):
        code = error.response.status_code
        what = ("rejected the API key" if code in (401, 403) else "has no such endpoint" if code == 404
                else "had an internal error" if code >= 500 else "rejected the request")
        return f"{code} {responses.get(code, 'Error')}: {subject} {what}."
    if isinstance(error, requests.Timeout):
        return f"Timed out: {subject} didn't answer at {url}."
    if isinstance(error, requests.exceptions.SSLError):
        return f"TLS error: {subject} at {url} has an invalid certificate."
    if isinstance(error, requests.ConnectionError):
        reason = str(error)
        cause = ("DNS failure" if any(marker in reason for marker in DNS_MARKERS)
                 else "Connection refused" if "refused" in reason else "Connection error")
        return f"{cause}: {subject} unreachable at {url}."
    return f"Request error: {subject} at {url} ({type(error).__name__})."


def rejection_detail(error_body: dict) -> str:
    """RomM's JSON error body ({"detail": text} or a list of {"loc", "msg"}) as a sentence."""
    detail = error_body.get("detail", error_body)
    if isinstance(detail, list):
        detail = "; ".join(f"{'.'.join(map(str, d['loc']))}: {d['msg']}" for d in detail)
    return f"{str(detail).rstrip('.')}."


def describe_rejection(upload_response: dict) -> str:
    """Why RomM refused an upload."""
    return f"RomM rejected the upload: {rejection_detail(upload_response)}"
