// Builds the result object both tools return to the MCP client.

export function textResult(text: string, isError = false) {
    return { content: [{ type: 'text' as const, text }], isError };
}