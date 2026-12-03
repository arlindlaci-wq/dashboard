"""Minimal Jira (Server / Data Center) client with a small in-memory cache."""
import base64
import json
import os
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

DEFAULT_JQL = (
    'project = TH AND status = Closed AND ("Reporter Region" ~ Netherlands OR '
    '"Reporter Region" ~ Spain) AND resolved >= startOfMonth() AND '
    "resolved <= endOfMonth() ORDER BY resolved DESC"
)


class JiraError(Exception):
    pass


class Jira:
    def __init__(self):
        self.base = os.getenv("JIRA_URL", "").rstrip("/")
        self.token = os.getenv("JIRA_TOKEN", "")  # Personal Access Token (Bearer)
        self.user = os.getenv("JIRA_USER", "")  # optional: basic auth instead of PAT
        self.password = os.getenv("JIRA_PASSWORD", "")
        self.jql = os.getenv("JIRA_JQL") or DEFAULT_JQL
        self.region_field_name = os.getenv("JIRA_REGION_FIELD", "Reporter Region")
        self.cache_ttl = int(os.getenv("JIRA_CACHE_SECONDS", "300"))
        ca = os.getenv("JIRA_CA_BUNDLE")  # corporate CA file, if Jira uses an internal cert
        self.ssl_ctx = ssl.create_default_context(cafile=ca) if ca else ssl.create_default_context()
        self._region_field_id = None
        self._cache = None
        self._cache_at = 0.0
        self._lock = threading.Lock()

    @property
    def configured(self):
        return bool(self.base and (self.token or (self.user and self.password)))

    def _get(self, path, params=None):
        url = f"{self.base}{path}"
        if params:
            url += "?" + urllib.parse.urlencode(params)
        req = urllib.request.Request(url, headers={"Accept": "application/json"})
        if self.token:
            req.add_header("Authorization", f"Bearer {self.token}")
        else:
            cred = base64.b64encode(f"{self.user}:{self.password}".encode()).decode()
            req.add_header("Authorization", f"Basic {cred}")
        try:
            with urllib.request.urlopen(req, timeout=30, context=self.ssl_ctx) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:300]
            if e.code in (401, 403):
                raise JiraError(f"Jira rejected the credentials (HTTP {e.code}). Check JIRA_TOKEN.")
            raise JiraError(f"Jira returned HTTP {e.code}: {detail}")
        except urllib.error.URLError as e:
            raise JiraError(f"Cannot reach Jira at {self.base}: {e.reason}")

    def _region_field(self):
        """Look up the custom field id (e.g. customfield_12345) for 'Reporter Region'."""
        if self._region_field_id is None:
            fields = self._get("/rest/api/2/field")
            match = next((f for f in fields if f.get("name") == self.region_field_name), None)
            self._region_field_id = match["id"] if match else ""
        return self._region_field_id

    def field_ids(self):
        """Map of field name -> field id (e.g. 'Company Name' -> 'customfield_12345'), cached."""
        if getattr(self, "_field_ids", None) is None:
            self._field_ids = {f.get("name"): f.get("id") for f in self._get("/rest/api/2/field")}
        return self._field_ids

    def _search(self, fields, jql=None, limit=2000, page_size=100):
        issues, start = [], 0
        while True:
            page = self._get(
                "/rest/api/2/search",
                {"jql": jql or self.jql, "fields": ",".join(fields), "startAt": start, "maxResults": page_size},
            )
            issues += page.get("issues", [])
            start += len(page.get("issues", []))
            if not page.get("issues") or start >= page.get("total", 0) or start >= limit:
                return issues

    def summary(self, force=False):
        with self._lock:
            if not force and self._cache and time.time() - self._cache_at < self.cache_ttl:
                return self._cache
            region_id = self._region_field()
            fields = ["summary", "assignee", "reporter", "priority", "issuetype",
                      "created", "resolutiondate", "status"]
            if region_id:
                fields.append(region_id)
            raw = self._search(fields)
            self._cache = build_summary(raw, region_id, self.base, self.jql)
            self._cache_at = time.time()
            return self._cache


def _text(value):
    """Turn a Jira field value (string, option, user, list) into plain text."""
    if value is None:
        return ""
    if isinstance(value, list):
        return ", ".join(filter(None, (_text(v) for v in value)))
    if isinstance(value, dict):
        return value.get("value") or value.get("displayName") or value.get("name") or ""
    return str(value)


def _region(value):
    text = _text(value)
    for name in ("Netherlands", "Spain"):
        if name.lower() in text.lower():
            return name
    return text or "Unknown"


def _parse(ts):
    # Jira format: 2026-11-20T10:15:30.000+0100
    return datetime.strptime(ts, "%Y-%m-%dT%H:%M:%S.%f%z") if ts else None


def build_summary(raw, region_id, base, jql):
    issues, by_region, by_assignee, by_day, hours = [], {}, {}, {}, []
    for it in raw:
        f = it.get("fields", {})
        created, resolved = _parse(f.get("created")), _parse(f.get("resolutiondate"))
        region = _region(f.get(region_id)) if region_id else "Unknown"
        assignee = _text(f.get("assignee")) or "Unassigned"
        res_hours = round((resolved - created).total_seconds() / 3600, 1) if created and resolved else None
        if res_hours is not None:
            hours.append(res_hours)
        if resolved:
            day = resolved.date().isoformat()
            by_day.setdefault(day, {})
            by_day[day][region] = by_day[day].get(region, 0) + 1
        by_region[region] = by_region.get(region, 0) + 1
        by_assignee[assignee] = by_assignee.get(assignee, 0) + 1
        issues.append({
            "key": it.get("key"),
            "url": f"{base}/browse/{it.get('key')}",
            "summary": f.get("summary", ""),
            "region": region,
            "assignee": assignee,
            "reporter": _text(f.get("reporter")),
            "priority": _text(f.get("priority")),
            "type": _text(f.get("issuetype")),
            "created": f.get("created"),
            "resolved": f.get("resolutiondate"),
            "resolution_hours": res_hours,
        })
    hours.sort()
    return {
        "total": len(issues),
        "by_region": dict(sorted(by_region.items(), key=lambda kv: -kv[1])),
        "by_assignee": dict(sorted(by_assignee.items(), key=lambda kv: -kv[1])),
        "by_day": dict(sorted(by_day.items())),
        "avg_resolution_hours": round(sum(hours) / len(hours), 1) if hours else None,
        "median_resolution_hours": hours[len(hours) // 2] if hours else None,
        "region_field_found": bool(region_id),
        "issues": issues,
        "jql": jql,
        "jql_url": f"{base}/issues/?jql={urllib.parse.quote(jql)}",
        "fetched_at": datetime.now().astimezone().isoformat(),
    }
