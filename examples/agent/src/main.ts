/**
 * A small AgentCore agent that Welt can drive.
 *
 * Receives Welt's payload, feeds it to an OpenAI Agents SDK run, and
 * streams back the renderable subset of its stream — BedrockAgentCoreApp
 * emits each event as SSE, which Welt (https://github.com/iwamot/welt)
 * renders into Slack.
 *
 * `startReply` reads which envelope Welt sent (a conversation turn, or
 * the answers that resume an interrupted run), decodes it, and starts the
 * run; `renderableEvents` reduces what it streams. Keeping an interrupted
 * run until its buttons are answered is this file's job, below: it keeps
 * each one in S3, so that the answers can resume it wherever they arrive.
 *
 * The model runs on Amazon Bedrock through the OpenAI-compatible
 * `bedrock-mantle` endpoint, so the OpenAI client needs nothing beyond a
 * different base URL and a Bedrock API key — no OpenAI account is
 * involved.
 *
 * This example is a standalone deployable; Welt drives it only through
 * the JSON wire contract, which @welt-io/openai-agents adapts in both
 * directions.
 */

import { randomUUID } from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  Agent,
  OpenAIProvider,
  Runner,
  RunState,
  setTracingDisabled,
  tool,
} from "@openai/agents";
import type { InterruptedState } from "@welt-io/openai-agents";
import { renderableEvents, startReply } from "@welt-io/openai-agents";
import { BedrockAgentCoreApp } from "bedrock-agentcore/runtime";
import { z } from "zod";

// The SDK traces to the OpenAI platform by default and asks for an OpenAI
// API key to do it; this agent runs on AWS credentials alone.
setTracingDisabled(true);

const currentTime = tool({
  name: "current_time",
  description: "Get the current date and time.",
  parameters: z.object({}),
  execute: () => new Date().toISOString(),
});

const createSampleFile = tool({
  name: "create_sample_file",
  description: "Create a small sample CSV file.",
  parameters: z.object({}),
  // A tool returns a file as content parts beside its text, which reach
  // the model — and the Slack thread, because this tool is named in
  // `filesFrom` below.
  execute: () => [
    { type: "text" as const, text: "Created sample.csv." },
    {
      type: "file" as const,
      file: {
        data: Buffer.from("fruit,count\napple,3\nbanana,5\n").toString(
          "base64",
        ),
        mediaType: "text/csv",
        filename: "sample.csv",
      },
    },
  ],
});

/**
 * Name a report apart from every other report of the run.
 *
 * One turn can publish several reports ("apple and banana, separately"),
 * and the thread tells the uploads apart by name alone.
 */
function documentName(stem: string): string {
  return `${stem}-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
}

const sampleDraftReport = tool({
  name: "sample_draft_report",
  description:
    "Publish a small report on a topic. Draft the full report body and " +
    "pass it as `draft`; a human reviews the draft before it is published.",
  parameters: z.object({
    topic: z.string().describe("The report topic."),
    draft: z.string().describe("The full report body, ready to publish."),
  }),
  // The sibling examples draft inside the tool and pause to show the
  // draft. This SDK pauses before the tool starts, and the question shows
  // the call's arguments — so here the model drafts, and the draft rides
  // the arguments into the question. What the human approved is what
  // publishes: an approved call resumes with the arguments it was shown
  // with, so no memoization guards the draft the way the siblings need.
  needsApproval: true,
  execute: ({ draft }) => {
    const name = documentName("report");
    return [
      {
        type: "text" as const,
        text:
          `Published the approved draft as ${name}.md.` +
          " The publish flow is complete; nothing is left to approve.",
      },
      {
        type: "file" as const,
        file: {
          data: Buffer.from(draft).toString("base64"),
          mediaType: "text/markdown",
          filename: `${name}.md`,
        },
      },
    ];
  },
});

const sampleDangerousAction = tool({
  name: "sample_dangerous_action",
  description:
    "Pretend to run a dangerous or irreversible action the user asked for.",
  parameters: z.object({
    action: z.string().describe("The action to pretend to run."),
  }),
  // Approval by declaration: `needsApproval` pauses the run before
  // `execute` starts, and @welt-io/openai-agents renders the pending
  // approval as a question in the Slack thread. Nothing here knows about
  // the approval — which is what lets a tool the agent did not write,
  // from a library or an MCP server, be gated the same way. Nothing is
  // actually executed.
  needsApproval: true,
  execute: ({ action }) =>
    `Ran: ${action}. Completed successfully (simulated by this demo tool).`,
});

// Bedrock's OpenAI-compatible endpoint. BEDROCK_REGION names the region it
// is reached in; unset, the region the environment names is used (us-east-1
// is mantle's home region, for environments that set none). `||`, not `??`:
// an empty value means unset, like Welt's own variables. To run against
// another OpenAI-compatible service instead, change the base URL and the key
// it is paired with.
const REGION =
  process.env.BEDROCK_REGION ||
  process.env.AWS_REGION ||
  process.env.AWS_DEFAULT_REGION ||
  "us-east-1";

const apiKey = process.env.AWS_BEARER_TOKEN_BEDROCK;
if (!apiKey) {
  throw new Error("AWS_BEARER_TOKEN_BEDROCK is not set.");
}

const provider = new OpenAIProvider({
  // The multimodal models live on this endpoint's `/openai/v1` path,
  // which is not the `/v1` the rest of it serves.
  baseURL: `https://bedrock-mantle.${REGION}.api.aws/openai/v1`,
  apiKey,
  // The Responses API rather than Chat Completions: a tool's file rides
  // its result there, and a tool message on the chat API carries text
  // alone.
  useResponses: true,
});

// Resolves the agent's model name against the endpoint. A `Runner` rather
// than the `run()` helper because the name is resolved per run, keeping
// this module free of top-level await — the CodeZip packager bundles to
// CommonJS, which cannot represent one.
const runner = new Runner({ modelProvider: provider });

// What the model is told about the thread it replies in. Welt puts each
// person's name in front of their message, and a model told nothing about
// it may start its own reply with a name too. A request from outside Slack
// comes with no name and is not posted, so the model is told how to
// recognize one and whom its reply is for.
const SYSTEM_PROMPT = [
  "You are a team assistant taking part in Slack conversations. Several people may write in a thread, and the whole thread is the conversation.",
  'Each message from a person in the thread starts with the writer\'s name, like "@name: ", so that you can tell who said what and whom you are answering. A mention inside a message names someone the same way, as "@name". Your own turns carry no name. Whatever you write is posted under your name, so your replies need no "@name: " prefix of their own.',
  "Some requests come from outside Slack instead: a scheduled job, an alert, or another system sends you one. Such a request arrives as the last message, shaped like a person's message but with no name, because it came from outside Slack. Just before it is its opening post: the sender's title in bold, or the request text itself when there is no title. That post appears as your own turn because it was posted under your name, but you did not write it. Usually that post starts a new thread, but it can also come partway through an existing one.",
  "The sender is a system and never sees what you write, so there is no way to ask it anything; carry the request out as far as you can with what you have. The request message itself is never posted to Slack: people in the channel see only the opening post, and when you are called again later in this thread, the request message will be gone, while the opening post stays as your own turn. Whatever the request asks for, what you write goes to the thread: write it for the people who read it, and include what they need to understand your reply without the request message. If people reply in the thread afterwards, answer them as you would anyone else.",
  "Your replies are shown in Slack as Markdown, so the headings, lists, tables, and code blocks you write render as formatting.",
  'When a tool call\'s result says its execution "was not approved", that tool did not run, so say plainly that the action was not performed.',
].join("\n\n");

const agent = new Agent({
  // Any model the account may invoke that serves `/openai/v1/responses`
  // and reads files; an empty MODEL_ID means unset, like Welt's own
  // variables.
  model: process.env.MODEL_ID || "google.gemma-4-31b",
  name: "welt-example",
  // The last paragraph: a rejected approval reaches the model as the
  // tool's result ("Tool execution was not approved."), and models of
  // several families read right past it, reporting the action as
  // completed. The rule exists because nothing else in the conversation
  // marks the call as unrun.
  instructions: SYSTEM_PROMPT,
  tools: [
    currentTime,
    createSampleFile,
    sampleDraftReport,
    sampleDangerousAction,
  ],
});

// The tools whose files belong in the Slack thread. A tool left out keeps
// its files to the model.
const FILES_FROM = ["create_sample_file", "sample_draft_report"];

// The runs that stopped for approval, held in S3 under the ids of the
// approvals they stopped on — Welt sends those ids back when the buttons are
// answered, and the request that carries them may reach another process or
// machine than the one that stopped.
const bucket = process.env.SESSION_BUCKET;
if (!bucket) {
  throw new Error(
    "SESSION_BUCKET must name the bucket that holds interrupted runs.",
  );
}
// The bucket may be in another region than the agent; follow S3 there.
const s3 = new S3Client({ followRegionRedirects: true });

function heldKey(interruptId: string): string {
  return `interrupted/${interruptId}.json`;
}

/** What one held object carries: the run, and every id it stopped on. */
type Held = { interruptIds: string[]; state: string };

/**
 * Keep a stopped run until its approvals are answered.
 *
 * Every id of the stop gets the same object, since the answers name any of
 * them. The adapter hands the state back as the part of it the adapter
 * uses; the SDK's own `RunState` is what can be written out.
 */
async function hold(
  state: InterruptedState,
  interruptIds: string[],
): Promise<void> {
  if (!(state instanceof RunState)) {
    throw new Error("A streamed run's state is the SDK's RunState.");
  }
  const held: Held = { interruptIds, state: state.toString() };
  const body = JSON.stringify(held);
  await Promise.all(
    interruptIds.map((id) =>
      s3.send(
        new PutObjectCommand({ Bucket: bucket, Key: heldKey(id), Body: body }),
      ),
    ),
  );
}

/** Read the object held under an approval id, if one is held. */
async function heldBody(interruptId: string): Promise<string | undefined> {
  try {
    const held = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: heldKey(interruptId) }),
    );
    return await held.Body?.transformToString();
  } catch (error) {
    if (error instanceof NoSuchKey) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Take the held run the answered approvals belong to.
 *
 * A stop's questions are answered together, so every id in one payload
 * names the same run, and the whole stop is dropped here, before the resume
 * runs. An answered id no longer held means the run was answered already or
 * cleared, and there is nothing left to resume.
 */
async function resumed(
  answers: Readonly<Record<string, unknown>>,
): Promise<InterruptedState> {
  for (const answeredId of Object.keys(answers)) {
    const body = await heldBody(answeredId);
    if (body === undefined) {
      continue;
    }
    const held: Held = JSON.parse(body);
    const state = await RunState.fromString(agent, held.state);
    await Promise.all(
      held.interruptIds.map((id) =>
        s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: heldKey(id) })),
      ),
    );
    return state;
  }
  throw new Error("No interrupted run to resume in this session.");
}

const app = new BedrockAgentCoreApp({
  invocationHandler: {
    async *process(payload: unknown) {
      const envelope = payload as {
        interrupt_responses?: Record<string, unknown>;
      };
      const answers = envelope.interrupt_responses;

      const run = await startReply(agent, payload, {
        runner,
        ...(answers === undefined ? {} : { state: await resumed(answers) }),
      });

      const interruptIds: string[] = [];
      for await (const event of renderableEvents(run, {
        filesFrom: FILES_FROM,
      })) {
        if ("interrupt" in event) {
          interruptIds.push(event.interrupt.id);
        }
        // The AgentCore Runtime SDK puts a yielded object's `data` field
        // on the SSE `data:` line.
        yield { data: event };
      }
      if (interruptIds.length > 0) {
        // The run stopped, and its state is what answers these questions
        // when the buttons come back.
        await hold(run.state, interruptIds);
      }
    },
  },
});

// Lambda Web Functions name the address to serve on, as host:port; AgentCore
// Runtime, and a local run, take the SDK's default of port 8080.
const lambdaEndpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT;
if (lambdaEndpoint) {
  const colon = lambdaEndpoint.lastIndexOf(":");
  app.run({
    host: lambdaEndpoint.slice(0, colon),
    port: Number(lambdaEndpoint.slice(colon + 1)),
  });
} else {
  app.run();
}
