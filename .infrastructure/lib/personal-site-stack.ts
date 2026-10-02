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
import * as s3 from "aws-cdk-lib/aws-s3";
import { CONFIG } from "./config";

/**
 * Phase 1 of the personal site move. Static files and the Godot web export
 * are on S3 and CloudFront for thonbecker.biz and www. The Spring Boot app
 * stays on the old server until phase 2 adds the Lightsail instance.
 *
 * thonbecker.biz is on Cloudflare, not Route53. The first deploy waits until
 * the DNS-only ACM validation CNAMEs are in Cloudflare. Do not point the
 * apex or www at this distribution until the phase 3 cutover.
 */
export class PersonalSiteStack extends Stack {
  public readonly distribution: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const webBucket = new s3.Bucket(this, "WebBucket", {
      bucketName: CONFIG.personalSite.webBucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: "abort-incomplete-uploads",
          enabled: true,
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });

    const webCertificate = new acm.Certificate(this, "WebCertificate", {
      domainName: CONFIG.personalSite.apexDomainName,
      subjectAlternativeNames: [CONFIG.personalSite.wwwDomainName],
      validation: acm.CertificateValidation.fromDns(),
    });

    const webRewrite = new cloudfront.Function(this, "WebRewrite", {
      comment:
        "Match the apex nginx try_files, and send /tankgame to its index",
      code: cloudfront.FunctionCode.fromInline(
        [
          "function handler(event) {",
          "  var request = event.request;",
          "  var uri = request.uri;",
          "  if (uri === '/tankgame') {",
          "    return {",
          "      statusCode: 301,",
          "      statusDescription: 'Moved Permanently',",
          "      headers: { location: { value: '/tankgame/' } }",
          "    };",
          "  }",
          "  if (uri.endsWith('/')) {",
          "    request.uri += 'index.html';",
          "  } else if (uri.indexOf('.') === -1) {",
          "    request.uri += '.html';",
          "  }",
          "  return request;",
          "}",
        ].join("\n"),
      ),
    });

    this.distribution = new cloudfront.Distribution(this, "WebDistribution", {
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(webBucket),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        compress: true,
        functionAssociations: [
          {
            function: webRewrite,
            eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
          },
        ],
      },
      defaultRootObject: "index.html",
      domainNames: [
        CONFIG.personalSite.apexDomainName,
        CONFIG.personalSite.wwwDomainName,
      ],
      certificate: webCertificate,
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cloudfront.HttpVersion.HTTP3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
    });

    new CfnOutput(this, "WebDomainName", {
      value: CONFIG.personalSite.apexDomainName,
    });
    new CfnOutput(this, "WebBucketName", {
      value: webBucket.bucketName,
    });
    new CfnOutput(this, "DistributionId", {
      value: this.distribution.distributionId,
    });
    new CfnOutput(this, "DistributionDomainName", {
      value: this.distribution.distributionDomainName,
      description:
        "Cloudflare CNAME target for thonbecker.biz and www. Do not switch DNS until the phase 3 cutover.",
    });
  }
}
