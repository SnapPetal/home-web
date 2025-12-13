import { type APIGatewayProxyEvent } from "aws-lambda";
import {
  PollyClient,
  SynthesizeSpeechCommand,
  type VoiceId,
} from "@aws-sdk/client-polly";
import {
  TranslateClient,
  TranslateTextCommand,
} from "@aws-sdk/client-translate";
import { Buffer } from "buffer";
import { Readable } from "stream";
import { type SendVoiceResponse } from "../types/global";

const pollyClient = new PollyClient({});
const translateClient = new TranslateClient({});

const VALID_VOICES = new Set(["Joanna", "Matthew", "Lupe"]);

export const handler = async (
  event: APIGatewayProxyEvent,
): Promise<SendVoiceResponse> => {
  // Default to Matthew voice and add some default text
  let text =
    event?.body ??
    "To hear your own script, you need to include text in the message body of your restful request to the API Gateway";
  const voiceParam = event?.queryStringParameters?.voice ?? "Matthew";
  const translateFrom = event?.queryStringParameters?.translateFrom ?? "en";
  const translateTo = event?.queryStringParameters?.translateTo ?? "en";

  if (!VALID_VOICES.has(voiceParam)) {
    return sendRes(
      400,
      "Only Joanna, Matthew and Lupe support the newscaster style",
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

  // Use Polly to translate text into speech
  const command = new SynthesizeSpeechCommand({
    OutputFormat: "mp3",
    Engine: "neural",
    TextType: "ssml",
    Text: text,
    VoiceId: voice,
  });

  const audio = await pollyClient.send(command);

  if (audio.AudioStream) {
    // Convert the stream to a buffer
    const audioBuffer = await streamToBuffer(audio.AudioStream);

    return {
      statusCode: 200,
      headers: {
        "Content-Type": "audio/mpeg",
      },
      body: audioBuffer.toString("base64"),
      isBase64Encoded: true,
    };
  }

  throw new Error("AudioStream is not available.");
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

const sendRes = (status: number, body: string): SendVoiceResponse => {
  return {
    statusCode: status,
    headers: {
      "Content-Type": "text/html",
    },
    body,
    isBase64Encoded: false,
  };
};
