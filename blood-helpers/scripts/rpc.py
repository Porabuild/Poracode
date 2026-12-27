"""Use the isolated owner's documented pairing-token flow on loopback."""
import http.client
import json

from lab import compact, require


class Client:
    def __init__(self, ready):
        self.ready = ready
        self.token = None
        access = self.post("/oauth/token", {"grantType": "pairing-token", "credential": ready["pairingToken"]})
        self.token = access.get("access_token") or access.get("accessToken")
        require(self.token, "no local access token")

    def post(self, path, body, *, headers=None, timeout=65):
        conn = http.client.HTTPConnection(self.ready["host"], self.ready["port"], timeout=timeout)
        headers = {"Content-Type": "application/json", **(headers or {})}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        try:
            conn.request("POST", path, compact(body), headers)
            reply = conn.getresponse()
            data = reply.read()
            require(reply.status == 200, f"HTTP {reply.status} for {path}")
            return json.loads(data)
        finally:
            conn.close()

    def rpc(self, method, **payload):
        result = self.post("/api/v1/supervisor/rpc", dict(method=method, payload=payload))
        require(result.get("ok"), f"{method} failed: {str(result.get('error'))[:250]}")
        return result["result"]
