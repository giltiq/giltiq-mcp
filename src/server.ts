import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type ApiError, GiltiqApiClient } from "./api-client.js";

type FetchFn = typeof globalThis.fetch;

export interface CreateServerOptions {
	apiKey?: string;
	baseUrl?: string;
	fetchFn?: FetchFn;
	/** When true + apiKey set, start with auth-only tools disabled until first successful call */
	lazyAuth?: boolean;
}

export function createGiltiqServer(options: CreateServerOptions = {}) {
	const client = new GiltiqApiClient({
		apiKey: options.apiKey,
		baseUrl: options.baseUrl,
		fetchFn: options.fetchFn,
	});

	const mcpServer = new McpServer(
		{ name: "giltiq-mcp", version: "0.3.0" },
		{
			capabilities: { tools: { listChanged: true } },
			instructions:
				"Giltiq MCP server for EU VAT validation. Validates against VIES + BZSt with automatic failover. Supports §18e UStG qualified confirmations for German tax compliance.",
		},
	);

	const shouldLazyEnable = options.lazyAuth === true && client.isAuthenticated;
	let authToolsEnabled = client.isAuthenticated && !shouldLazyEnable;

	function enableAuthTools() {
		if (authToolsEnabled) return;
		authToolsEnabled = true;
		qualifiedTool.enable();
		getConfirmationTool.enable();
		listConfirmationsTool.enable();
		usageTool.enable();
		claimTool.enable();
		try {
			mcpServer.sendToolListChanged();
		} catch {
			// Not connected yet, ignore
		}
	}

	// --- Tool: validate_vat_id (always enabled) ---
	mcpServer.registerTool(
		"validate_vat_id",
		{
			description:
				"Validate an EU VAT ID against multiple sources (VIES + Germany's BZSt) with automatic failover and cached fallback. Returns structured company data with parsed address and source freshness indicator. Works when VIES is down.",
			inputSchema: {
				vat_id: z.string().describe("EU VAT ID to validate (e.g. DE811575812)"),
				force_live: z
					.boolean()
					.optional()
					.describe("Skip cache and query validation source in real time"),
			},
		},
		async ({ vat_id, force_live }) => {
			const result = await client.validateVatId(vat_id, {
				forceLive: force_live,
			});

			if (isApiError(result)) {
				return errorResult(result);
			}

			// Lazy enable auth tools on first successful authenticated call
			if (shouldLazyEnable && !authToolsEnabled) {
				enableAuthTools();
			}

			return successResult(result);
		},
	);

	// --- Tool: check_api_status (always enabled) ---
	mcpServer.registerTool(
		"check_api_status",
		{
			description:
				"Check real-time availability and latency of VIES and BZSt upstream sources. Shows which source is active, whether failover is engaged, and per-source latency in milliseconds.",
		},
		async () => {
			const result = await client.checkStatus();
			return { content: [{ type: "text" as const, text: result }] };
		},
	);

	// --- Tool: qualified_confirmation (auth-only, may be lazy) ---
	const qualifiedTool = mcpServer.registerTool(
		"qualified_confirmation",
		{
			description:
				"Request a legally binding BZSt qualified confirmation per §18e UStG — required for audit-proof cross-border VAT exemption in Germany. Returns official confirmation with company match details and a receipt_id you can use with get_qualified_confirmation to retrieve this record later for audit purposes. Included from the Starter plan: 100 per calendar month on Starter, 1,000 on Business; the API returns 402 QUALIFIED_QUOTA_EXCEEDED (with limit and used) once the allowance is spent, and 402 PLAN_REQUIRED on the free plan. Requires requester_vat_id: your own German VAT ID (DE + 9 digits); a missing or non-German value returns 400 INVALID_REQUESTER_VAT_ID before BZSt is called. The receipt belongs to the account, not the API key. No other MCP server provides this.",
			inputSchema: {
				vat_id: z
					.string()
					.describe(
						"EU VAT ID to check (must be DE prefix for qualified confirmation)",
					),
				requester_vat_id: z
					.string()
					.describe(
						"Your own German VAT ID (DE + 9 digits), sent to BZSt as the requesting party. Required.",
					),
				company_name: z
					.string()
					.optional()
					.describe("Company name to match against BZSt registry"),
				company_street: z
					.string()
					.optional()
					.describe("Company street address to match"),
				company_city: z.string().optional().describe("Company city to match"),
				company_zip: z
					.string()
					.optional()
					.describe("Company postal code to match"),
				reference: z
					.string()
					.max(128)
					.optional()
					.describe(
						"Your own label for the receipt, e.g. an invoice number (max 128 chars). Stored on the receipt and searchable via list_qualified_confirmations.",
					),
			},
		},
		async ({
			vat_id,
			requester_vat_id,
			company_name,
			company_street,
			company_city,
			company_zip,
			reference,
		}) => {
			const result = await client.qualifiedConfirmation(vat_id, {
				requesterVatId: requester_vat_id,
				companyName: company_name,
				companyStreet: company_street,
				companyCity: company_city,
				companyZip: company_zip,
				reference,
			});

			if (isApiError(result)) {
				return errorResult(result);
			}

			return successResult(result);
		},
	);

	// --- Tool: get_qualified_confirmation (auth-only, may be lazy) ---
	const getConfirmationTool = mcpServer.registerTool(
		"get_qualified_confirmation",
		{
			description:
				"Retrieve a past qualified confirmation by receipt id (receipts are account-owned and survive key rotation). Use this for §18e UStG audit evidence — fetch a receipt Giltiq issued in a prior validation call.",
			inputSchema: {
				receipt_id: z
					.string()
					.describe("Giltiq receipt id (e.g. GQ-QC-20260410-A7K2M9P4R3)"),
			},
		},
		async ({ receipt_id }) => {
			const result = await client.getQualifiedConfirmation(receipt_id);

			if (isApiError(result)) {
				return errorResult(result);
			}

			return successResult(result);
		},
	);

	// --- Tool: verify_qualified_confirmation (public endpoint, always enabled) ---
	mcpServer.registerTool(
		"verify_qualified_confirmation",
		{
			description:
				"Verify that a qualified confirmation receipt is unaltered. Public check, no API key needed: Giltiq recomputes the SHA-256 content hash and compares it with the hash stored at issue time. Optionally pass the hash printed on the receipt. Returns integrity: verified, mismatch or unhashed (issued before checksums existed). Contains no customer data.",
			inputSchema: {
				receipt_id: z
					.string()
					.describe("Giltiq receipt id (e.g. GQ-QC-20260410-A7K2M9P4R3)"),
				content_hash: z
					.string()
					.regex(/^[0-9a-fA-F]{64}$/)
					.optional()
					.describe(
						"Hash printed on the receipt (64 hex characters). If given, the result includes matches_supplied_hash.",
					),
			},
		},
		async ({ receipt_id, content_hash }) => {
			const result = await client.verifyQualifiedConfirmation(
				receipt_id,
				content_hash,
			);

			if (isApiError(result)) {
				return errorResult(result);
			}

			return successResult(result);
		},
	);

	// --- Tool: list_qualified_confirmations (auth-only, may be lazy) ---
	const listConfirmationsTool = mcpServer.registerTool(
		"list_qualified_confirmations",
		{
			description:
				"List qualified confirmation receipts you've issued, newest first. Filter by target_vat_id to find past audits of a specific customer.",
			inputSchema: {
				target_vat_id: z
					.string()
					.optional()
					.describe("Filter receipts by target VAT ID"),
				reference: z
					.string()
					.max(128)
					.optional()
					.describe(
						"Filter receipts by the exact reference you supplied at issue time (e.g. an invoice number)",
					),
				limit: z
					.number()
					.optional()
					.describe("Maximum number of results to return"),
				cursor: z
					.string()
					.optional()
					.describe("Pagination cursor from a previous list call"),
			},
		},
		async ({ target_vat_id, reference, limit, cursor }) => {
			const result = await client.listQualifiedConfirmations({
				targetVatId: target_vat_id,
				reference,
				limit,
				cursor,
			});

			if (isApiError(result)) {
				return errorResult(result);
			}

			return successResult(result);
		},
	);

	// --- Tool: get_usage (auth-only, may be lazy) ---
	const usageTool = mcpServer.registerTool(
		"get_usage",
		{
			description:
				"Get current API usage for the authenticated account: calls used, monthly limit, tier, and days until reset. Useful for agents to self-regulate before hitting limits.",
		},
		async () => {
			const result = await client.getUsage();

			if (isApiError(result)) {
				return errorResult(result);
			}

			return successResult(result);
		},
	);

	// --- Tool: claim_account (auth-only, may be lazy) ---
	const claimTool = mcpServer.registerTool(
		"claim_account",
		{
			description:
				"Attach a verified email to this account (accounts created without an email must do this before checkout). Without `email` it returns a short-lived claim_url (1 hour) to hand to a human; with `email` the verification mail is sent now. Returns 409 ALREADY_CLAIMED if the account already has a verified email; limited to 3 starts per hour.",
			inputSchema: {
				email: z
					.string()
					.email()
					.optional()
					.describe("Address to send the verification mail to"),
				lang: z
					.enum(["de", "en"])
					.optional()
					.describe("Language of the mail and claim page"),
			},
		},
		async ({ email, lang }) => {
			const result = await client.claimAccount({ email, lang });

			if (isApiError(result)) {
				return errorResult(result);
			}

			return successResult(result);
		},
	);

	// Disable auth-only tools if not authenticated or lazy
	if (!authToolsEnabled) {
		qualifiedTool.disable();
		getConfirmationTool.disable();
		listConfirmationsTool.disable();
		usageTool.disable();
		claimTool.disable();
	}

	// --- Direct tool call helper for testing ---
	async function callTool(
		name: string,
		args: Record<string, unknown>,
	): Promise<CallToolResult> {
		const tools = (
			mcpServer as unknown as {
				_registeredTools: Record<
					string,
					{
						handler: (args: Record<string, unknown>) => Promise<CallToolResult>;
					}
				>;
			}
		)._registeredTools;
		const tool = tools[name];
		if (!tool) {
			throw new Error(`Tool not found: ${name}`);
		}
		return tool.handler(args);
	}

	return {
		mcpServer,
		callTool,
	};
}

function isApiError(result: unknown): result is ApiError {
	return (
		typeof result === "object" &&
		result !== null &&
		"error" in result &&
		!("valid" in result)
	);
}

function successResult(data: unknown): CallToolResult {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
	};
}

function errorResult(error: ApiError): CallToolResult {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(error, null, 2) }],
		isError: true,
	};
}
