import urllib.request, json

key = "re_fKh8oHVu_JeCavBH7WbnDPeS2jwK2RRK5"

ids = [
    "01a0c920-3f9c-7cea-9c2b-7aedddc8923a",
    "01a0c920-4040-736c-b4b2-d26ab5b6c62a",
]

for i in ids:
    req = urllib.request.Request(
        f"https://api.resend.com/emails/{i}",
        headers={
            "Authorization": f"Bearer {key}",
            "User-Agent": "Mozilla/5.0 resend-node/3.0.0",
        }
    )
    try:
        with urllib.request.urlopen(req) as r:
            print(i, "->", r.status, json.dumps(json.loads(r.read()), indent=2))
    except urllib.error.HTTPError as e:
        print(i, "ERR", e.code, e.read().decode())
