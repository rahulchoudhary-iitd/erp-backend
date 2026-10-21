#!/usr/bin/env bash
# Builds the API and deploys template.yaml to AWS Lambda with the plain AWS CLI (no SAM CLI needed).
#
# First deploy - pass the secrets (they are kept as stack parameters afterwards):
#   MONGO_URI='mongodb+srv://...' JWT_ACCESS_SECRET=... JWT_REFRESH_SECRET=... SETUP_TOKEN=... scripts/deploy-lambda.sh
# Later deploys (code only):
#   scripts/deploy-lambda.sh
# Optional: STACK (default erp-api), AWS_REGION (default from aws config), SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS/MAIL_FROM,
#           CORS_ORIGINS, APP_URL.
set -euo pipefail
cd "$(dirname "$0")/.."

STACK="${STACK:-erp-api}"
REGION="${AWS_REGION:-$(aws configure get region || echo ap-south-1)}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
ARTIFACTS="${STACK}-artifacts-${ACCOUNT}-${REGION}"

echo "==> build"
npm run build
rm -rf .lambda && mkdir .lambda
cp -R dist package.json package-lock.json .lambda/
(cd .lambda && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)

echo "==> artifact bucket s3://${ARTIFACTS}"
if ! aws s3api head-bucket --bucket "$ARTIFACTS" --region "$REGION" 2>/dev/null; then
  if [ "$REGION" = us-east-1 ]; then
    aws s3api create-bucket --bucket "$ARTIFACTS" --region "$REGION" >/dev/null
  else
    aws s3api create-bucket --bucket "$ARTIFACTS" --region "$REGION" --create-bucket-configuration LocationConstraint="$REGION" >/dev/null
  fi
  aws s3api put-public-access-block --bucket "$ARTIFACTS" --region "$REGION" \
    --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
fi

echo "==> package"
aws cloudformation package --region "$REGION" --template-file template.yaml --s3-bucket "$ARTIFACTS" --s3-prefix "$STACK" \
  --output-template-file .lambda-packaged.yaml >/dev/null

# Only parameters that are set are overridden; the rest keep their current stack values on later deploys.
OVERRIDES=()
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

echo "==> deploy stack ${STACK} (${REGION})"
aws cloudformation deploy --region "$REGION" --stack-name "$STACK" --template-file .lambda-packaged.yaml \
  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --no-fail-on-empty-changeset \
  ${OVERRIDES[@]+--parameter-overrides "${OVERRIDES[@]}"}

URL="$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)"
echo
echo "API: ${URL%/}"
echo "Health: $(curl -s "${URL%/}/health" || echo 'not reachable yet')"
