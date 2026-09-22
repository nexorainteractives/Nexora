import urllib.request, json, time, boto3, sys

BASE = "https://8hxm0uu86k.execute-api.us-east-2.amazonaws.com"
ddb = boto3.resource('dynamodb', region_name='us-east-2')
users_table = ddb.Table('NexoraUsers')
data_table = ddb.Table('NexoraUserData')
email_table = ddb.Table('NexoraEmailIndex')

target_email = sys.argv[1] if len(sys.argv) > 1 else "delivered@resend.dev"

def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
        headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())

uname = "nxtest_" + str(int(time.time()))
pw = "TestPass123"

print(f"Testing full email flow to: {target_email}\n")

print("1) register:", call("POST", "/auth/register", {"username": uname, "password": pw}))
status, login1 = call("POST", "/auth/login", {"username": uname, "password": pw})
token = login1.get("token")
print(f"2) login: {status}")

status, result = call("POST", "/auth/email/start", {"username": uname, "token": token, "email": target_email})
print(f"3) email/start -> {status}: {result}")

if status == 200:
    item = users_table.get_item(Key={"username": uname}).get("Item", {})
    code = item.get("pendingEmailCode")
    print(f"4) DDB code stored: {code}")

users_table.delete_item(Key={"username": uname})
data_table.delete_item(Key={"username": uname})
try: email_table.delete_item(Key={"email": target_email})
except: pass
print("\ncleanup done")
