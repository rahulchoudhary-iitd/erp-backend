#!/usr/bin/env bash
# Builds the API and deploys template.yaml to AWS Lambda with the plain AWS CLI (no SAM CLI needed).
#
# The app code (~0.5 MB zipped) and its production node_modules (a Lambda layer, ~17 MB) are uploaded separately. The layer
# is keyed by a hash of package-lock.json, so it is only rebuilt and re-sent when dependencies change - an ordinary deploy
# uploads the small code zip only. Uploads are resumable (5 MB parts, each retried), which matters on a slow connection.
#
# First deploy - pass the secrets (they are kept as stack parameters afterwards):
#   MONGO_URI='mongodb+srv://...' JWT_ACCESS_SECRET=... JWT_REFRESH_SECRET=... SETUP_TOKEN=... scripts/deploy-lambda.sh
# Later deploys (code only):
#   scripts/deploy-lambda.sh
# Optional: STACK (default erp-api), AWS_REGION (default from aws config), SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS/MAIL_FROM,
#           CORS_ORIGINS, APP_URL, API_DOMAIN + API_CERT_ARN (custom domain of the HTTP API; ACM certificate in the same region).
set -euo pipefail
cd "$(dirname "$0")/.."

STACK="${STACK:-erp-api}"
REGION="${AWS_REGION:-$(aws configure get region || echo ap-south-1)}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
ARTIFACTS="${STACK}-artifacts-${ACCOUNT}-${REGION}"
# bump when the way the layer is built changes, so a fresh one is made even if package-lock.json did not change
LAYER_RECIPE="node22-arm64-trim-v1"

s3() { aws s3api --region "$REGION" "$@"; }
exists() { s3 head-object --bucket "$ARTIFACTS" --key "$1" >/dev/null 2>&1; }

# put a file into the artifact bucket; files over 8 MB go up as a multipart upload whose parts are retried one by one
upload() {
  local file="$1" key="$2" size
  size=$(wc -c <"$file" | tr -d ' ')
  if [ "$size" -le $((8 * 1024 * 1024)) ]; then
    for i in 1 2 3 4 5 6; do
      s3 put-object --bucket "$ARTIFACTS" --key "$key" --body "$file" >/dev/null && return 0
      echo "    upload interrupted, retrying ($i)..."; sleep $((i * 5))
    done
    return 1
  fi
  local tmp uid n=0 parts='[]' etag
  tmp=$(mktemp -d)
  split -b 5m "$file" "$tmp/part."
  uid=$(s3 create-multipart-upload --bucket "$ARTIFACTS" --key "$key" --query UploadId --output text)
  for p in "$tmp"/part.*; do
    n=$((n + 1)); etag=''
    for i in 1 2 3 4 5 6 7 8; do
      etag=$(s3 upload-part --bucket "$ARTIFACTS" --key "$key" --upload-id "$uid" --part-number "$n" --body "$p" --query ETag --output json 2>/dev/null) && break
      echo "    part $n interrupted, retrying ($i)..."; etag=''; sleep $((i * 5))
    done
    if [ -z "$etag" ]; then s3 abort-multipart-upload --bucket "$ARTIFACTS" --key "$key" --upload-id "$uid" || true; rm -rf "$tmp"; return 1; fi
    parts=$(jq -c --argjson e "$etag" --argjson n "$n" '. + [{ETag: $e, PartNumber: $n}]' <<<"$parts")
    echo "    part $n/$(ls "$tmp" | wc -l | tr -d ' ') sent"
  done
  s3 complete-multipart-upload --bucket "$ARTIFACTS" --key "$key" --upload-id "$uid" --multipart-upload "{\"Parts\":$parts}" >/dev/null
  rm -rf "$tmp"
}

echo "==> artifact bucket s3://${ARTIFACTS}"
if ! s3 head-bucket --bucket "$ARTIFACTS" 2>/dev/null; then
  if [ "$REGION" = us-east-1 ]; then
    s3 create-bucket --bucket "$ARTIFACTS" >/dev/null
  else
    s3 create-bucket --bucket "$ARTIFACTS" --create-bucket-configuration LocationConstraint="$REGION" >/dev/null
  fi
  s3 put-public-access-block --bucket "$ARTIFACTS" \
    --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
fi

echo "==> build"
npm run build
rm -rf .lambda && mkdir .lambda
cp -R dist package.json .lambda/
find .lambda/dist -name '*.map' -delete
rm -f .lambda-app.zip && (cd .lambda && zip -qr -9 ../.lambda-app.zip .)
CODE_KEY="${STACK}/code/app-$(shasum -a 256 .lambda-app.zip | cut -c1-16).zip"

DEPS_HASH=$( (cat package-lock.json; echo "$LAYER_RECIPE") | shasum -a 256 | cut -c1-16)
LAYER_KEY="${STACK}/layers/deps-${DEPS_HASH}.zip"
if exists "$LAYER_KEY"; then
  echo "==> dependencies unchanged - reusing layer ${LAYER_KEY}"
else
  echo "==> dependencies changed - building layer ${LAYER_KEY}"
  rm -rf .lambda-layer && mkdir -p .lambda-layer/nodejs
  cp package.json package-lock.json .lambda-layer/nodejs/
  (cd .lambda-layer/nodejs && npm ci --omit=dev --ignore-scripts --no-audit --no-fund && rm package.json package-lock.json)
  # nothing at runtime reads these
  find .lambda-layer/nodejs/node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -iname 'CHANGELOG*' -o -iname 'README*' \) -delete
  rm -f .lambda-layer.zip && (cd .lambda-layer && zip -qr -9 ../.lambda-layer.zip .)
  echo "    uploading $(du -h .lambda-layer.zip | cut -f1) layer"
  upload .lambda-layer.zip "$LAYER_KEY"
fi

if exists "$CODE_KEY"; then echo "==> code unchanged"; else echo "==> uploading $(du -h .lambda-app.zip | cut -f1) app code"; upload .lambda-app.zip "$CODE_KEY"; fi

# Only parameters that are set are overridden; the rest keep their current stack values on later deploys.
OVERRIDES=("ArtifactBucket=${ARTIFACTS}" "CodeS3Key=${CODE_KEY}" "DepsLayerS3Key=${LAYER_KEY}")
add() { [ -n "${!1:-}" ] && OVERRIDES+=("$2=${!1}") || true; }
add MONGO_URI MongoUri
add JWT_ACCESS_SECRET JwtAccessSecret
add JWT_REFRESH_SECRET JwtRefreshSecret
add SETUP_TOKEN SetupToken
add CORS_ORIGINS CorsOrigins
add APP_URL AppUrl
add SMTP_HOST SmtpHost
add SMTP_PORT SmtpPort
add SMTP_USER SmtpUser
add SMTP_PASS SmtpPass
add MAIL_FROM MailFrom
add API_DOMAIN ApiDomain
add API_CERT_ARN ApiCertificateArn
add WS_DOMAIN WsDomain
add WS_CERT_ARN WsCertificateArn
add VAPID_PUBLIC_KEY VapidPublicKey
add VAPID_PRIVATE_KEY VapidPrivateKey

echo "==> deploy stack ${STACK} (${REGION})"
aws cloudformation deploy --region "$REGION" --stack-name "$STACK" --template-file template.yaml \
  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --no-fail-on-empty-changeset \
  --parameter-overrides "${OVERRIDES[@]}"

URL="$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)"
echo
echo "API: ${URL%/}"
echo "Health: $(curl -s "${URL%/}/health" || echo 'not reachable yet')"
