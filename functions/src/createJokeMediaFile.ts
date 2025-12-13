import {
  type APIGatewayProxyEvent,
  type APIGatewayProxyResult,
} from "aws-lambda";
import { Polly, Translate, S3, config } from "aws-sdk";
import { type SendVoiceResponse, type SendResponse } from "../types/global";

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

  // Try to detect joke structure - common patterns:
  // 1. Question followed by answer (Why...? Because...)
  // 2. Setup with a newline / break before punchline
  // 3. Setup with dash or colon before punchline

  // Pattern 1: Question mark followed by text (typical Q&A joke)
  const questionMatch = escapedText.match(/^(.*?\?)\s*([\s\S]+)$/);
  if (questionMatch) {
    const [, setup, punchline] = questionMatch;
    return `<speak>
      <amazon:domain name="conversational">
        <prosody rate="medium">
          ${setup.trim()}<prosody pitch="+5%">?</prosody>
          <break time="1s"/>
          <emphasis level="moderate">${punchline.trim()}</emphasis>
        </prosody>
      </amazon:domain>
    </speak>`;
  }

  // Pattern 2: Newline separating setup and punchline
  const newlineMatch = escapedText.match(/^(.*?)\n+([\s\S]+)$/);
  if (newlineMatch) {
    const [, setup, punchline] = newlineMatch;
    return `<speak>
      <amazon:domain name="conversational">
        <prosody rate="medium">
          ${setup.trim()}
          <break time="800ms"/>
          <emphasis level="moderate">${punchline.trim()}</emphasis>
        </prosody>
      </amazon:domain>
    </speak>`;
  }

  // Pattern 3: Dash or colon separating setup and punchline
  const dashMatch = escapedText.match(/^(.*?)\s*[-–—:]\s*([\s\S]+)$/);
  if (dashMatch) {
    const [, setup, punchline] = dashMatch;
    return `<speak>
      <amazon:domain name="conversational">
        <prosody rate="medium">
          ${setup.trim()}
          <break time="800ms"/>
          <emphasis level="moderate">${punchline.trim()}</emphasis>
        </prosody>
      </amazon:domain>
    </speak>`;
  }

  // Default: Just wrap in conversational domain with medium pace
  return `<speak>
    <amazon:domain name="conversational">
      <prosody rate="medium">
        ${escapedText}
      </prosody>
    </amazon:domain>
  </speak>`;
};

export const handler = async (
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> => {
  let text =
    event.body ||
    "To hear your own script, you need to include text in the message body of your restful request to the API Gateway";

  const voice = event.queryStringParameters?.voice ?? "Matthew";
  const translateFrom = event.queryStringParameters?.translateFrom ?? "en";
  const translateTo = event.queryStringParameters?.translateTo ?? "en";
  // Voices that support conversational style
  const validVoices = [
    "Joanna",
    "Matthew",
    "Ivy",
    "Kendra",
    "Kimberly",
    "Salli",
    "Joey",
    "Justin",
  ];

  if (!validVoices.includes(voice)) {
    return sendRes(
      400,
      JSON.stringify({
        error: "Invalid voice",
        message: "Voice not supported for conversational style",
        validVoices: validVoices,
      }),
    );
  }

  // If we passed in a translation language, use translate to do the translation
  if (translateTo !== translateFrom) {
    const translate = new Translate();

    const translateParams = {
      Text: text,
      SourceLanguageCode: translateFrom,
      TargetLanguageCode: translateTo,
    };

    const rawTranslation = await translate
      .translateText(translateParams)
      .promise();
    text = rawTranslation.TranslatedText;
  }

  // Format joke with SSML for natural delivery
  const ssmlText = formatJokeWithSSML(text);

  // Use Polly to translate text into speech
  const polly = new Polly();
  const params = {
    OutputFormat: "ogg_vorbis",
    Engine: "neural",
    TextType: "ssml",
    Text: ssmlText,
    VoiceId: voice,
  };

  const synthesis = await polly.synthesizeSpeech(params).promise();

  const now = new Date();
  config.update({ region: "us-east-1" });
  const s3 = new S3({ apiVersion: "2006-03-01" });

  const uploadParams = {
    Bucket: "cdn-page-stack-processedmediabucket446d3976-oonhpdwdpfzq",
    Body: synthesis.AudioStream,
    Key: `DadJokes/${now.getFullYear()}${now.getMonth()}${now.getDate()}.ogg`,
  };

  // call S3 to retrieve an upload file to a specified bucket
  const response = await s3.upload(uploadParams).promise();
  return sendVoiceRes(
    200,
    JSON.stringify({
      success: true,
      message: "Joke audio file created successfully",
      data: response,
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
