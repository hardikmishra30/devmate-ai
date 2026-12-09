// DevMate AI: entry point.
//
// This file only wires things together: create the MCP server, register the tools,
// and start talking over stdio. All real work lives in the modules it imports.
//
// IMPORTANT: stdout is the MCP channel, so never print to it. In Node, the console methods named
// log, info and debug all write to stdout. Use console.error (stderr) for every log message.

import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { SERVER_NAME, SERVER_VERSION } from './config/index.js';
import { registerAnalyzeDependenciesTool } from './tools/analyze-dependencies.js';
import { registerCheckProjectScriptsTool } from './tools/check-project-scripts.js';
import { registerFindReferencesTool } from './tools/find-references.js';
import { registerFindTodosTool } from './tools/find-todos.js';
import { registerGitHistoryTool } from './tools/git-history.js';
import { registerGitStatusTool } from './tools/git-status.js';
import { registerProjectInfoTool } from './tools/project-info.js';
import { registerSearchCodeTool } from './tools/search-code.js';

function createServer(): McpServer {
    const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

    registerProjectInfoTool(server);
    registerSearchCodeTool(server);
    registerFindTodosTool(server);
    registerGitStatusTool(server);
    registerGitHistoryTool(server);
    registerAnalyzeDependenciesTool(server);
    registerCheckProjectScriptsTool(server);
    registerFindReferencesTool(server);

    return server;
}

void serveStdio(createServer);
console.error('[devmate-ai] MCP server running on stdio');
