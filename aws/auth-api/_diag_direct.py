import urllib.request, json

key = "re_fKh8oHVu_JeCavBH7WbnDPeS2jwK2RRK5"

payload = {
    "from": "Nexora <noreply@send.thenexoraproject.xyz>",
    "to": ["admin@thenexoraproject.xyz"],
    "subject": "DIAGNOSTIC - Nexora email from send. subdomain",
    "html": "<h1>Testing from send.thenexoraproject.xyz</h1><p>If you see this, the subdomain sender works.</p>"
}

req = urllib.request.Request(
    "https://api.resend.com/emails",
    data=json.dumps(payload).encode(),
    method="POST",
    headers={
        "Authorization": f"Bearer {key}",
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 resend-node/3.0.0",
    }
)
try:
    with urllib.request.urlopen(req) as r:
        print("Status:", r.status)
        for h in r.headers.items():
            print(f"  {h[0]}: {h[1]}")
        print("Body:", r.read().decode())
except urllib.error.HTTPError as e:
    print("ERR", e.code)
    for h in e.headers.items():
        print(f"  {h[0]}: {h[1]}")
    print("Body:", e.read().decode())
