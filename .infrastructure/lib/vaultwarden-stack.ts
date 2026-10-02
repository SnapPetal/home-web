import {
  Duration,
  RemovalPolicy,
  SecretValue,
  Stack,
  StackProps,
  CfnOutput,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lightsail from "aws-cdk-lib/aws-lightsail";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { CONFIG } from "./config";

/**
 * Vaultwarden on a Lightsail container service (Nano, one node).
 *
 * Lightsail containers have no persistent disk. The database is a new
 * database on the existing Lightsail Postgres `personal-database`.
 * Attachments, Sends, the icon cache, and the RSA key live in S3 via
 * Vaultwarden's OpenDAL `s3` feature. `TMP_FOLDER` and `TEMPLATES_FOLDER`
 * stay on the container's local disk because OpenDAL cannot host them.
 *
 * `CfnContainer` does not set `containerServiceDeployment` or
 * `publicDomainNames`. `.infrastructure/vaultwarden/deploy.sh` compiles
 * Vaultwarden 1.37.3 with `--features sqlite,mysql,postgresql,s3` (the
 * published `vaultwarden/server` image omits `s3`), pushes it to ECR, and
 * injects secrets at deploy time. The container does not roll until
 * `vaultwarden/runtime` has `cutoverReady` set to `yes`.
 */
export class VaultwardenStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, "VaultwardenDataBucket", {
      bucketName: CONFIG.vaultwarden.bucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: "abort-incomplete-uploads",
          enabled: true,
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
      cors: [
        {
          allowedHeaders: ["*"],
          allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD],
          allowedOrigins: [`https://${CONFIG.vaultwarden.domainName}`],
          exposedHeaders: ["ETag"],
          maxAge: 3600,
        },
      ],
    });

    const user = new iam.User(this, "VaultwardenS3User", {
      userName: "vaultwarden-s3-user",
    });
    bucket.grantReadWrite(user);

    const accessKey = new iam.CfnAccessKey(this, "VaultwardenS3AccessKey", {
      userName: user.userName,
    });

    const s3Secret = new secretsmanager.Secret(this, "VaultwardenS3Secret", {
      secretName: CONFIG.vaultwarden.s3SecretName,
      secretObjectValue: {
        service: SecretValue.unsafePlainText("vaultwarden-s3"),
        accessKeyId: SecretValue.resourceAttribute(accessKey.ref),
        secretAccessKey: SecretValue.resourceAttribute(
          accessKey.attrSecretAccessKey,
        ),
        region: SecretValue.unsafePlainText(CONFIG.region),
        bucket: SecretValue.unsafePlainText(bucket.bucketName),
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // backup-to-glacier.sh runs as nextcloud-db-backup-user. After the
    // files leave the container disk, that user has to read this bucket
    // to put attachments and Sends in the Deep Archive archive.
    const backupUser = iam.User.fromUserName(
      this,
      "GlacierBackupUser",
      "nextcloud-db-backup-user",
    );
    backupUser.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "ReadVaultwardenDataForGlacier",
        actions: ["s3:ListBucket", "s3:GetBucketLocation"],
        resources: [bucket.bucketArn],
      }),
    );
    backupUser.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "GetVaultwardenObjectsForGlacier",
        actions: ["s3:GetObject"],
        resources: [bucket.arnForObjects("*")],
      }),
    );

    // Applied only when the secret is created. Fill it during the
    // maintenance window. Leave cutoverReady as "no" until pgloader and
    // the S3 copy have finished.
    const runtimeSecret = new secretsmanager.Secret(
      this,
      "VaultwardenRuntimeSecret",
      {
        secretName: CONFIG.vaultwarden.runtimeSecretName,
        description:
          "Vaultwarden Postgres, admin token, and SMTP settings. Injected into the Lightsail deployment. Lightsail stores container environment variables in plaintext.",
        generateSecretString: {
          secretStringTemplate: JSON.stringify({
            dbHost: "REPLACE_ME",
            dbPort: "5432",
            dbUser: "REPLACE_ME",
            dbPassword: "REPLACE_ME",
            adminToken: "REPLACE_ME",
            smtpFrom: "REPLACE_ME",
            smtpUsername: "REPLACE_ME",
            smtpPassword: "REPLACE_ME",
            cutoverReady: "no",
          }),
          generateStringKey: "generatedUnused",
          excludePunctuation: true,
          passwordLength: 32,
        },
        removalPolicy: RemovalPolicy.RETAIN,
      },
    );

    const certificate = new lightsail.CfnCertificate(this, "Certificate", {
      certificateName: CONFIG.vaultwarden.certificateName,
      domainName: CONFIG.vaultwarden.domainName,
    });

    // Nano is 0.25 vCPU, 512 MB RAM, $7/month at scale 1.
    // Vaultwarden is an API process. It does not transcode.
    const service = new lightsail.CfnContainer(this, "Service", {
      serviceName: CONFIG.vaultwarden.serviceName,
      power: "nano",
      scale: 1,
      privateRegistryAccess: {
        ecrImagePullerRole: { isActive: true },
      },
    });

    const repository = new ecr.Repository(this, "Repository", {
      repositoryName: CONFIG.vaultwarden.repositoryName,
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.MUTABLE,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          description: "Keep the last 10 Vaultwarden images",
          maxImageCount: 10,
        },
      ],
    });
    repository.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "AllowLightsailPull",
        principals: [
          new iam.ArnPrincipal(
            service.attrPrivateRegistryAccessEcrImagePullerRolePrincipalArn,
          ),
        ],
        actions: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
      }),
    );

    new CfnOutput(this, "ServiceName", {
      value: CONFIG.vaultwarden.serviceName,
    });
    new CfnOutput(this, "ServiceUrl", {
      value: service.attrUrl,
      description:
        "Default Lightsail URL. It bypasses the Cloudflare WAF. Use its hostname as the Cloudflare CNAME target only after the certificate is attached.",
    });
    new CfnOutput(this, "RepositoryUri", {
      value: repository.repositoryUri,
    });
    new CfnOutput(this, "CertificateName", {
      value: certificate.certificateName,
    });
    new CfnOutput(this, "DomainName", {
      value: CONFIG.vaultwarden.domainName,
    });
    new CfnOutput(this, "RuntimeSecretName", {
      value: runtimeSecret.secretName,
    });
    new CfnOutput(this, "S3SecretName", {
      value: s3Secret.secretName,
    });
    new CfnOutput(this, "BucketName", {
      value: bucket.bucketName,
    });
    new CfnOutput(this, "Version", {
      value: CONFIG.vaultwarden.version,
    });
  }
}
