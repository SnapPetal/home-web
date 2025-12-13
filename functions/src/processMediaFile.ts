import { S3Client, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { type APIGatewayProxyEvent } from "aws-lambda";

const s3Client = new S3Client({});

export const handler = async (event: APIGatewayProxyEvent): Promise<string> => {
  console.log(event);
  const bucketName = "cdn-page-stack-processedmediabucket446d3976-oonhpdwdpfzq";

  const command = new ListObjectsV2Command({ Bucket: bucketName });
  const objects = await s3Client.send(command);

  // Extract the names of the files
  const fileNames = objects.Contents?.map((file) => file.Key) ?? [];

  // Filter out only .jpg and .heic files
  const filteredFileNames = fileNames.filter(
    (fileName) =>
      fileName !== null &&
      fileName !== undefined &&
      (fileName.endsWith(".jpg") || fileName.endsWith(".heic")),
  );

  // Return the names in a JSON format
  return JSON.stringify(filteredFileNames);
};
