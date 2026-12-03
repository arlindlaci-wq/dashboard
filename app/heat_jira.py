"""Jira tickets (TH, ONCALL, RME) for the Customer Heat page, fetched by the server."""
import os
import re
import threading
import time
from datetime import datetime

from app.jira import Jira, JiraError

DEFAULT_JQL = 'project in (TH, ONCALL, RME) AND created >= "2026-05-01" ORDER BY created DESC'

# Field names as they appear in Jira; the first one that exists on a ticket is used.
ACCOUNT_FIELDS = ["SFDC Account Name", "Company Name", "Account Name", "Customer Name"]
CASE_FIELDS = ["SFDC Case #", "SFDC Case Number"]
SOURCE_FIELDS = ["Escalation Source"]
ENGAGEMENT_FIELDS = ["Engagement type", "Engagement Type"]


def _text(v):
    if v is None:
        return ""
    if isinstance(v, list):
        return ", ".join(filter(None, (_text(x) for x in v)))
    if isinstance(v, dict):
        return v.get("value") or v.get("displayName") or v.get("name") or ""
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    return str(v).strip()


def _ts(s):
    """Jira timestamp -> epoch milliseconds."""
    if not s:
        return None
    try:
        return int(datetime.strptime(s, "%Y-%m-%dT%H:%M:%S.%f%z").timestamp() * 1000)
    except ValueError:
        return None


class HeatJira:
    def __init__(self, jira: Jira):
        self.jira = jira
        self.jql = os.getenv("HEAT_JIRA_JQL") or DEFAULT_JQL
        self.limit = int(os.getenv("HEAT_JIRA_LIMIT", "30000"))
        self.cache_ttl = int(os.getenv("HEAT_JIRA_CACHE_SECONDS", "900"))
        self._cache = None
        self._cache_at = 0.0
        self._lock = threading.Lock()

    @property
    def configured(self):
        return self.jira.configured

    def data(self, force=False):
        with self._lock:
            if not force and self._cache and time.time() - self._cache_at < self.cache_ttl:
                return self._cache
            ids = self.jira.field_ids()
            pick = lambda names: [ids[n] for n in names if n in ids]
            acct_ids, case_ids = pick(ACCOUNT_FIELDS), pick(CASE_FIELDS)
            source_ids, eng_ids = pick(SOURCE_FIELDS), pick(ENGAGEMENT_FIELDS)
            fields = ["summary", "project", "issuetype", "status", "priority", "created", "resolutiondate",
                      *acct_ids, *case_ids, *source_ids, *eng_ids]
            raw = self.jira._search(fields, jql=self.jql, limit=self.limit, page_size=500)
            rows = []
            for it in raw:
                f = it.get("fields", {})
                first = lambda fids: next((t for t in (_text(f.get(i)) for i in fids) if t), "")
                project = (f.get("project") or {}).get("key") or it.get("key", "").split("-")[0]
                account = first(acct_ids)
                if not account:  # fall back to "Company - title" in the summary
                    m = re.match(r"^(.{3,80}?)\s+-\s+", f.get("summary") or "")
                    account = m.group(1).strip() if m else ""
                source = first(source_ids)
                kind = project
                if project == "RME":
                    kind = f"RME ({source})" if source else "RME"
                rows.append([
                    it.get("key"), project, kind, _text(f.get("issuetype")), account,
                    first(case_ids).lstrip("0"), _ts(f.get("created")), _ts(f.get("resolutiondate")),
                    _text(f.get("status")), _text(f.get("priority")), first(eng_ids), f.get("summary") or "",
                ])
            self._cache = {
                "configured": True,
                "base": self.jira.base,
                "jql": self.jql,
                "fields_found": {
                    "account": [n for n in ACCOUNT_FIELDS if n in ids], "case": [n for n in CASE_FIELDS if n in ids],
                    "escalation_source": [n for n in SOURCE_FIELDS if n in ids],
                },
                "columns": ["key", "project", "kind", "type", "account", "case", "created", "resolved",
                            "status", "priority", "engagement", "summary"],
                "rows": rows,
                "truncated": len(raw) >= self.limit,
                "fetched_at": datetime.now().astimezone().isoformat(),
            }
            self._cache_at = time.time()
            return self._cache
