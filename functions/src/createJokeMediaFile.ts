import {
  type APIGatewayProxyEvent,
  type APIGatewayProxyResult,
} from "aws-lambda";
import {
  PollyClient,
  SynthesizeSpeechCommand,
  type VoiceId,
} from "@aws-sdk/client-polly";
import {
  TranslateClient,
  TranslateTextCommand,
} from "@aws-sdk/client-translate";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { Readable } from "stream";
import { type SendVoiceResponse, type SendResponse } from "../types/global";

const pollyClient = new PollyClient({ region: "us-east-1" });
const translateClient = new TranslateClient({ region: "us-east-1" });
const s3Client = new S3Client({ region: "us-east-1" });

// Voices that support conversational style
const VALID_VOICES = new Set([
  "Joanna",
  "Matthew",
  "Ivy",
  "Kendra",
  "Kimberly",
  "Salli",
  "Joey",
  "Justin",
]);

/**
 * Formats joke text with SSML for natural conversational delivery
 * Adds pauses, emphasis, and prosody for better comedic timing
 */
const formatJokeWithSSML = (text: string): string => {
  // Escape any existing SSML tags in the text
  const escapedText = text.replace(/[<>&]/g, (char) => {
    const escapeMap: { [key: string]: string } = {
      "<": "&lt;",
      ">": "&gt;",
      "&": "&amp;",
    };
    return escapeMap[char];
  });

  // Simplified SSML - just use breaks for pauses, no prosody or emphasis
  // This ensures compatibility with neural voices

  // Pattern 1: Question mark followed by text (typical Q&A joke)
  const questionMatch = escapedText.match(/^(.*?\?)\s*([\s\S]+)$/);
  if (questionMatch) {
    const [, setup, punchline] = questionMatch;
    return `<speak>${setup.trim()}?<break time="1s"/>${punchline.trim()}</speak>`;
  }

  // Pattern 2: Newline separating setup and punchline
  const newlineMatch = escapedText.match(/^(.*?)\n+([\s\S]+)$/);
  if (newlineMatch) {
    const [, setup, punchline] = newlineMatch;
    return `<speak>${setup.trim()}<break time="800ms"/>${punchline.trim()}</speak>`;
  }

  // Pattern 3: Dash or colon separating setup and punchline
  const dashMatch = escapedText.match(/^(.*?)\s*[-–—:]\s*([\s\S]+)$/);
  if (dashMatch) {
    const [, setup, punchline] = dashMatch;
    return `<speak>${setup.trim()}<break time="800ms"/>${punchline.trim()}</speak>`;
  }

  // Default: Just plain text in speak tags
  return `<speak>${escapedText}</speak>`;
};

const streamToBuffer = async (
  stream: Readable | ReadableStream | Blob | Uint8Array,
): Promise<Buffer> => {
  // If it's already a Uint8Array, convert directly
  if (stream instanceof Uint8Array) {
    return Buffer.from(stream);
  }

  // If it's a Readable stream (Node.js), collect chunks
  if (stream instanceof Readable) {
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  throw new Error("Unsupported stream type");
};

export const handler = async (
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> => {
  let text =
    event.body ||
    "To hear your own script, you need to include text in the message body of your restful request to the API Gateway";

  const voiceParam = event.queryStringParameters?.voice ?? "Matthew";
  const translateFrom = event.queryStringParameters?.translateFrom ?? "en";
  const translateTo = event.queryStringParameters?.translateTo ?? "en";

  if (!VALID_VOICES.has(voiceParam)) {
    return sendRes(
      400,
      JSON.stringify({
        error: "Invalid voice",
        message: "Voice not supported for conversational style",
        validVoices: Array.from(VALID_VOICES),
      }),
    );
  }

  // Type-safe voice ID after validation
  const voice = voiceParam as VoiceId;

  // If we passed in a translation language, use translate to do the translation
  if (translateTo !== translateFrom) {
    const command = new TranslateTextCommand({
      Text: text,
      SourceLanguageCode: translateFrom,
      TargetLanguageCode: translateTo,
    });

    const rawTranslation = await translateClient.send(command);
    text = rawTranslation.TranslatedText ?? text;
  }

  // Format joke with SSML for natural delivery
  const ssmlText = formatJokeWithSSML(text);

  // Use Polly to translate text into speech
  const pollyCommand = new SynthesizeSpeechCommand({
    OutputFormat: "ogg_vorbis",
    Engine: "neural",
    TextType: "ssml",
    Text: ssmlText,
    VoiceId: voice,
  });

  const synthesis = await pollyClient.send(pollyCommand);

  if (!synthesis.AudioStream) {
    throw new Error("AudioStream is not available.");
  }

  // Convert stream to buffer
  const audioBuffer = await streamToBuffer(synthesis.AudioStream);

  const now = new Date();
  const bucket = "cdn-page-stack-processedmediabucket446d3976-oonhpdwdpfzq";
  const key = `DadJokes/${now.getFullYear()}${now.getMonth()}${now.getDate()}.ogg`;

  const uploadCommand = new PutObjectCommand({
    Bucket: bucket,
    Body: audioBuffer,
    Key: key,
  });

  // Upload to S3
  const response = await s3Client.send(uploadCommand);

  // Construct the S3 URL (SDK v3 doesn't return Location like v2 did)
  const location = `https://${bucket}.s3.us-east-1.amazonaws.com/${key}`;

  return sendVoiceRes(
    200,
    JSON.stringify({
      success: true,
      message: "Joke audio file created successfully",
      data: {
        ...response,
        Location: location,
        Bucket: bucket,
      },
      text: text,
      voice: voice,
      translation:
        translateTo !== translateFrom
          ? {
              from: translateFrom,
              to: translateTo,
            }
          : null,
    }),
  );
};

const sendVoiceRes = (status: number, body: string): SendVoiceResponse => {
  const response = {
    statusCode: status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Headers":
        "Content-Type,Access-Control-Allow-Headers,Access-Control-Allow-Origin,Access-Control-Allow-Methods",
      "Access-Control-Allow-Origin":
        "https://www.thonbecker.biz,https://thonbecker.biz",
      "Access-Control-Allow-Methods": "OPTIONS,GET",
    },
    body,
    isBase64Encoded: false,
  };
  return response;
};

const sendRes = (status: number, body: string): SendResponse => {
  const response = {
    statusCode: status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Headers":
        "Content-Type,Access-Control-Allow-Headers,Access-Control-Allow-Origin,Access-Control-Allow-Methods",
      "Access-Control-Allow-Origin":
        "https://www.thonbecker.biz,https://thonbecker.biz",
      "Access-Control-Allow-Methods": "OPTIONS,GET",
    },
    body,
  };
  return response;
};
