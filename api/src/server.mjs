import { serve } from "@hono/node-server";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { LambdaMicrovmsClient } from "@aws-sdk/client-lambda-microvms";
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { createApp } from "./app.mjs";

const env = process.env;
const s3 = new S3Client({});

// CognitoのクライアントIDはリビジョンの環境変数に入れられない(CloudFront -> エンドポイント -> リビジョン ->
// クライアント -> CloudFrontのコールバックURLと循環する)。画面用にTerraformが置くconfig.jsonから最初のリクエストで読む。
let cognitoVerifier;
const verifier = {
  verify(token) {
    cognitoVerifier ??= s3
      .send(new GetObjectCommand({ Bucket: env.WEB_BUCKET_NAME, Key: "config.json" }))
      .then(async ({ Body }) =>
        CognitoJwtVerifier.create({
          userPoolId: env.USER_POOL_ID,
          clientId: JSON.parse(await Body.transformToString()).clientId,
          tokenUse: "access",
        }),
      )
      .catch((error) => {
        cognitoVerifier = undefined;
        throw error;
      });
    return cognitoVerifier.then((v) => v.verify(token));
  },
};

const app = createApp({
  verifier,
  ddb: DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }),
  s3,
  microvms: new LambdaMicrovmsClient({}),
  cognito: new CognitoIdentityProviderClient({}),
  config: {
    table: env.TABLE_NAME,
    sharesTable: env.SHARES_TABLE_NAME,
    userPoolId: env.USER_POOL_ID,
    bucket: env.BUCKET_NAME,
    region: env.AWS_REGION,
    microvmImageArn: env.MICROVM_IMAGE_ARN,
    microvmRoleArn: env.MICROVM_ROLE_ARN,
    ingressConnectorArn: env.MICROVM_INGRESS_CONNECTOR_ARN,
    egressConnectorArn: env.MICROVM_EGRESS_CONNECTOR_ARN,
    sessionPort: env.SESSION_PORT ?? "8080",
    // 今のセッションのコードの版。違う版で起動したMicroVMは再利用しない。
    sessionCode: env.SESSION_CODE ?? "",
    trainingSteps: env.TRAIN_MAX_STEPS ?? "30000",
  },
});

// Web FunctionsはAWS_LAMBDA_HTTP_ENDPOINTで指定されたアドレスでの待ち受けを求める。ローカルでは3000番で動かす。
const [hostname, port] = (env.AWS_LAMBDA_HTTP_ENDPOINT ?? "localhost:3000").split(":");
serve({ fetch: app.fetch, hostname, port: Number(port) }, () => console.log(`listening on ${hostname}:${port}`));
