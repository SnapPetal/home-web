from datetime import datetime, timezone

import boto3


def handler(event, context):
    if datetime.now(timezone.utc) < datetime(2027, 2, 26, tzinfo=timezone.utc):
        raise RuntimeError("OpenCloud archive retention period has not ended")
    boto3.client("s3").put_bucket_lifecycle_configuration(
        Bucket="opencloud-files-thonbecker",
        LifecycleConfiguration={
            "Rules": [
                {
                    "ID": "expire-archive-versions",
                    "Status": "Enabled",
                    "Filter": {"Prefix": ""},
                    "Expiration": {"Days": 1},
                    "NoncurrentVersionExpiration": {"NoncurrentDays": 1},
                    "AbortIncompleteMultipartUpload": {"DaysAfterInitiation": 1},
                },
                {
                    "ID": "remove-expired-delete-markers",
                    "Status": "Enabled",
                    "Filter": {"Prefix": ""},
                    "Expiration": {"ExpiredObjectDeleteMarker": True},
                },
            ]
        },
    )
