import {Duration, RemovalPolicy, Stack, StackProps} from "aws-cdk-lib";
import {Construct} from "constructs";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as iam from "aws-cdk-lib/aws-iam";


export class CdnWebStack extends Stack {
    constructor(scope: Construct, id: string, props?: StackProps) {
        super(scope, id, props);
        const hostedZone = "thonbecker.com";
        const domainName = "cdn.thonbecker.com";
        const hostedZoneLookup = route53.HostedZone.fromLookup(this, "WebsiteHostedZone", {
            domainName: hostedZone,
        },);
        const websiteCert = new acm.Certificate(this, "WebsiteCert", {
            domainName: domainName, validation: acm.CertificateValidation.fromDns(hostedZoneLookup),
        });

        new s3.Bucket(this, "MediaBucket", {
            removalPolicy: RemovalPolicy.RETAIN,
            autoDeleteObjects: false,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            encryption: s3.BucketEncryption.S3_MANAGED,
        });

        const processedMediaBucket = new s3.Bucket(this, "ProcessedMediaBucket", {
            removalPolicy: RemovalPolicy.DESTROY, autoDeleteObjects: true, lifecycleRules: [{
                prefix: "DadJokes/",
                abortIncompleteMultipartUploadAfter: Duration.days(7),
                expiration: Duration.days(30)
            }]
        });

        const websiteDist = new cloudfront.Distribution(this, "WebsiteDist", {
            defaultBehavior: {
                origin: origins.S3BucketOrigin.withOriginAccessControl(processedMediaBucket),
                allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
                viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
                cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
            },
            minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
            httpVersion: cloudfront.HttpVersion.HTTP3,
            priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
            domainNames: [domainName],
            certificate: websiteCert,
        });

        const oacBucketPolicyStatement = new iam.PolicyStatement({
            effect: iam.Effect.ALLOW,
            principals: [new iam.ServicePrincipal('cloudfront.amazonaws.com')],
            actions: ['s3:GetObject'],
            resources: [processedMediaBucket.arnForObjects('*')],
            conditions: {
                "StringEquals": {
                    "AWS:SourceArn": websiteDist.distributionArn
                }
            }
        })

        processedMediaBucket.addToResourcePolicy(oacBucketPolicyStatement);

        new route53.ARecord(this, "WebisteDomainAlias", {
            zone: hostedZoneLookup,
            recordName: domainName,
            target: route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(websiteDist),),
        });
    }
}
