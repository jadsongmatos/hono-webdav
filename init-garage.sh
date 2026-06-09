#!/bin/sh
set -e

apk add --no-cache curl jq >/dev/null 2>&1

API="http://garage:3903"
AUTH="Authorization: Bearer garage-admin-token"
CREDS="/garage-config/credentials"

echo "Waiting for Garage..."
for i in $(seq 1 30); do
  if curl -sf -o /dev/null "$API/health" 2>/dev/null; then
    echo "Garage is up!"
    break
  fi
  sleep 1
done

echo "Getting node ID..."
NODE_ID=$(curl -sf -H "$AUTH" "$API/v2/GetClusterStatus" | jq -r '.nodes[0].id')
echo "Node ID: $NODE_ID"

echo "Assigning node to layout..."
curl -sf -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d "{\"roles\":[{\"id\":\"$NODE_ID\",\"zone\":\"dc1\",\"capacity\":1000000000,\"tags\":[\"default\"]}]}" \
  "$API/v2/UpdateClusterLayout"

echo "Applying layout..."
LAYOUT_VER=$(curl -sf -H "$AUTH" "$API/v2/GetClusterLayout" | jq -r '.version')
NEXT_VER=$((LAYOUT_VER + 1))
curl -sf -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d "{\"version\":$NEXT_VER}" \
  "$API/v2/ApplyClusterLayout"

echo "Creating key..."
KEY_JSON=$(curl -sf -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"name":"garage-docker"}' \
  "$API/v2/CreateKey")
AK=$(echo "$KEY_JSON" | jq -r '.accessKeyId')
SK=$(echo "$KEY_JSON" | jq -r '.secretAccessKey')
echo "Generated key: $AK"

echo "Creating bucket..."
curl -sf -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"globalAlias":"tld-cache"}' \
  "$API/v2/CreateBucket" 2>/dev/null || echo "Bucket may already exist"

echo "Getting bucket ID..."
BUCKET_ID=$(curl -sf -H "$AUTH" "$API/v2/ListBuckets" | jq -r '.[] | select(.globalAliases[] == "tld-cache") | .id' 2>/dev/null)
if [ -z "$BUCKET_ID" ]; then
  BUCKET_ID=$(curl -sf -H "$AUTH" "$API/v2/GetBucketInfo?globalAlias=tld-cache" | jq -r '.id' 2>/dev/null)
fi
echo "Bucket ID: $BUCKET_ID"

echo "Allowing key on bucket..."
curl -sf -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d "{\"bucketId\":\"$BUCKET_ID\",\"accessKeyId\":\"$AK\",\"permissions\":{\"read\":true,\"write\":true,\"owner\":true}}" \
  "$API/v2/AllowBucketKey"

echo "Writing credentials..."
cat > "$CREDS" <<EOF
S3_ACCESS_KEY=$AK
S3_SECRET_KEY=$SK
EOF

echo "Garage init done!"
