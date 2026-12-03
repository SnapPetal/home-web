import {
  Duration,
  RemovalPolicy,
  Stack,
  StackProps,
  CfnOutput,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as s3 from "aws-cdk-lib/aws-s3";
import { CONFIG } from "./config";

export class CdnWebStack extends Stack {
  public readonly processedMediaBucket: s3.Bucket;
  public readonly distribution: cloudfront.Distribution;
  public readonly certificate: acm.Certificate;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);
    const hostedZoneLookup = route53.HostedZone.fromLookup(
      this,
      "WebsiteHostedZone",
      {
        domainName: CONFIG.domain,
      },
    );
    const websiteCert = new acm.Certificate(this, "WebsiteCert", {
      domainName: CONFIG.cdnDomain,
      validation: acm.CertificateValidation.fromDns(hostedZoneLookup),
    });

    // Do not turn autoDeleteObjects off in the same deploy that removes its
    // tag. CloudFormation deletes the custom resource first, and that
    // resource's Delete handler empties the bucket while
    // aws-cdk:auto-delete-objects is still set.
    this.processedMediaBucket = new s3.Bucket(this, "ProcessedMediaBucket", {
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      cors: [
        {
          allowedOrigins: [
            "https://app.thonbecker.biz",
            "http://localhost:8080",
          ],
          allowedMethods: [
            s3.HttpMethods.PUT,
            s3.HttpMethods.GET,
            s3.HttpMethods.HEAD,
          ],
          allowedHeaders: ["*"],
          exposedHeaders: ["ETag"],
          maxAge: 3600,
        },
      ],
      lifecycleRules: [
        {
          prefix: "dadjokes/",
          abortIncompleteMultipartUploadAfter: Duration.days(7),
          expiration: Duration.days(30),
        },
        {
          prefix: "skatetricks/input/",
          abortIncompleteMultipartUploadAfter: Duration.days(1),
          expiration: Duration.days(1),
        },
        {
          prefix: "skatetricks/output/",
          abortIncompleteMultipartUploadAfter: Duration.days(7),
          expiration: Duration.days(30),
        },
      ],
    });

    const websiteDist = new cloudfront.Distribution(this, "WebsiteDist", {
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(
          this.processedMediaBucket,
        ),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy:
          cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        compress: true,
      },
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cloudfront.HttpVersion.HTTP3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      domainNames: [CONFIG.cdnDomain],
      certificate: websiteCert,
    });
    this.certificate = websiteCert;
    this.distribution = websiteDist;

    // Create Route53 record
    new route53.ARecord(this, "WebsiteDomainAlias", {
      zone: hostedZoneLookup,
      recordName: CONFIG.cdnDomain,
      target: route53.RecordTarget.fromAlias(
        new targets.CloudFrontTarget(websiteDist),
      ),
    });

    // Export bucket ARN for use in other stacks
    new CfnOutput(this, "ProcessedMediaBucketArn", {
      value: this.processedMediaBucket.bucketArn,
      description: "ARN of the processed media bucket",
      exportName: "ProcessedMediaBucketArn",
    });

    new CfnOutput(this, "ProcessedMediaBucketName", {
      value: this.processedMediaBucket.bucketName,
      description: "Name of the processed media bucket",
      exportName: "ProcessedMediaBucketName",
    });
  }
}
