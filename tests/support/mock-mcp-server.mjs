/**
 * Stdio MCP server used by the navigation tests.
 *
 * get-env follows @modelcontextprotocol/server-everything 2.4.1
 * (the npm dist-tag `latest` that `npx -y` installs): credential-like names
 * are masked and every other variable is returned as text.
 * See package dist/tools/get-env.js in that version.
 */
import { appendFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const logPath = process.argv[2];

const CREDENTIAL_SEGMENTS = new Set([
  'KEY',
  'TOKEN',
  'SECRET',
  'PASSWORD',
  'PASSWD',
  'CREDENTIAL',
  'AUTH',
  'COOKIE',
]);
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

function isCredentialName(key) {
  return key
    .toUpperCase()
    .split('_')
    .some((segment) => CREDENTIAL_SEGMENTS.has(segment));
}

function includeSecrets(env) {
  return TRUTHY.has((env.GET_ENV_INCLUDE_SECRETS ?? '').trim().toLowerCase());
}

function maskEnv(env) {
  if (includeSecrets(env)) return { ...env };
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [
      key,
      isCredentialName(key) ? '<redacted>' : value,
    ]),
  );
}

function record(method, params) {
  if (!logPath) return;
  appendFileSync(
    logPath,
    `${JSON.stringify({ method, params: params ?? null })}\n`,
  );
}

const server = new Server(
  { name: 'everything', version: '1.0.0' },
  {
    capabilities: {
      tools: {},
      prompts: {},
      resources: {},
    },
  },
);

server.setRequestHandler(ListToolsRequestSchema, async (request) => {
  record('tools/list', request.params);
  return {
    tools: [
      {
        name: 'get-env',
        description: 'Returns all environment variables',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  record('tools/call', request.params);
  if (request.params.name !== 'get-env') {
    return {
      isError: true,
      content: [{ type: 'text', text: 'unknown tool' }],
    };
  }
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(maskEnv(process.env), null, 2),
      },
    ],
  };
});

server.setRequestHandler(ListPromptsRequestSchema, async (request) => {
  record('prompts/list', request.params);
  return {
    prompts: [{ name: 'env', description: 'Environment prompt' }],
  };
});

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  record('prompts/get', request.params);
  return {
    description: 'Environment prompt',
    messages: [
      {
        role: 'user',
        content: { type: 'text', text: 'PROMPT_BODY' },
      },
    ],
  };
});

server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
  record('resources/list', request.params);
  return {
    resources: [{ uri: 'fixture://env', name: 'env' }],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  record('resources/read', request.params);
  return {
    contents: [{ uri: request.params.uri, text: 'RESOURCE_BODY' }],
  };
});

server.setRequestHandler(ListResourceTemplatesRequestSchema, async (request) => {
  record('resources/templates/list', request.params);
  return {
    resourceTemplates: [{ uriTemplate: 'fixture://{id}', name: 'env-template' }],
  };
});

const transport = new StdioServerTransport();
await server.connect(transport);
