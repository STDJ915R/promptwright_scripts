/**
 * Loopback content-normalizer proxy.
 *
 * The Copilot CLI runtime (a native binary) serializes assistant turns that
 * carry only tool calls as `content: null`. That is valid OpenAI, but strict
 * OpenAI-compatible providers (Ollama and some gateway builds) reject it with
 * messages like `invalid message content type: <nil>`.
 *
 * The runtime binary cannot be patched, so this proxy sits between the CLI and
 * the real provider: it rewrites `content: null` to "" on the way out and pipes
 * the response (including SSE streams) straight back.
 *
 * Scope: only Chat Completions request bodies (`messages[]`). Responses API
 * bodies (`input[]`) and the Anthropic wire format are intentionally not
 * handled and must not be routed here.
 */
import http from "http";
import https from "https";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "http";

/** How a null `content` field is normalized. */
export type ContentNormalizerStrategy = "empty-string" | "omit";

export interface ContentNormalizerOptions {
    /** Original provider baseUrl, e.g. "http://localhost:11434/v1". */
    upstreamBaseUrl: string;
    /** Rewrite strategy. Default: "empty-string". */
    strategy?: ContentNormalizerStrategy;
    /** Log each rewrite to stdout. */
    verbose?: boolean;
}

export interface NormalizeResult {
    /** True when at least one field was rewritten. */
    changed: boolean;
    /** Number of rewritten fields. */
    count: number;
    /** Re-serialized JSON (equals the original body when nothing changed). */
    text: string;
}

export class ContentNormalizer {
    /** The original baseUrl, kept verbatim so it can be matched by callers. */
    readonly upstreamBaseUrl: string;
    private readonly upstream: URL;
    private readonly strategy: ContentNormalizerStrategy;
    private readonly verbose: boolean;
    private server: http.Server | null = null;
    private port = 0;

    constructor(options: ContentNormalizerOptions) {
        this.upstreamBaseUrl = options.upstreamBaseUrl;
        this.upstream = new URL(options.upstreamBaseUrl);
        this.strategy = options.strategy ?? "empty-string";
        this.verbose = options.verbose ?? false;
    }

    /**
     * Address to hand to the CLI as `provider.baseUrl`.
     *
     * Keeps the upstream path prefix (e.g. "/v1") because the CLI appends its
     * own suffix ("/chat/completions", or the Azure deployment path).
     */
    get proxyBaseUrl(): string {
        const prefix = this.upstream.pathname.replace(/\/$/, "");
        return `http://127.0.0.1:${this.port}${prefix}`;
    }

    /** Bind to an ephemeral loopback port and return the proxy baseUrl. */
    async start(): Promise<string> {
        if (this.server) return this.proxyBaseUrl;

        const server = http.createServer((req, res) => this.handle(req, res));
        this.server = server;

        try {
            await new Promise<void>((resolve, reject) => {
                const onError = (error: Error) => {
                    server.removeListener("listening", onListening);
                    reject(error);
                };
                const onListening = () => {
                    server.removeListener("error", onError);
                    resolve();
                };
                server.once("error", onError);
                server.once("listening", onListening);
                server.listen(0, "127.0.0.1");
            });
        } catch (error) {
            this.server = null;
            throw error;
        }

        const address = server.address();
        this.port = typeof address === "object" && address ? address.port : 0;
        return this.proxyBaseUrl;
    }

    /** Close the listener. Idempotent. */
    async stop(): Promise<void> {
        const server = this.server;
        if (!server) return;
        this.server = null;
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    /**
     * Rewrite every `content: null` entry in a Chat Completions body.
     * Exposed for tests; `handle()` calls it for real traffic.
     */
    normalizeBody(json: unknown): NormalizeResult {
        let count = 0;
        const record = json as { messages?: unknown } | null;

        if (record && Array.isArray(record.messages)) {
            for (const message of record.messages) {
                if (!message || typeof message !== "object") continue;
                const entry = message as { content?: unknown };
                // Only an explicit null is rewritten; a missing field stays absent.
                if (entry.content === null) {
                    if (this.strategy === "omit") {
                        delete entry.content;
                    } else {
                        entry.content = "";
                    }
                    count += 1;
                }
            }
        }

        return { changed: count > 0, count, text: JSON.stringify(json) };
    }

    private handle(req: IncomingMessage, res: ServerResponse): void {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("error", () => res.destroy());

        req.on("end", () => {
            let body = Buffer.concat(chunks);
            const contentType = String(req.headers["content-type"] ?? "");

            if (contentType.includes("application/json") && body.length > 0) {
                try {
                    const parsed: unknown = JSON.parse(body.toString("utf8"));
                    const result = this.normalizeBody(parsed);
                    if (result.changed) {
                        if (this.verbose) {
                            console.log(
                                `[content-normalizer] rewrote ${result.count} null content field(s)`,
                            );
                        }
                        body = Buffer.from(result.text, "utf8");
                    }
                } catch {
                    // Not valid JSON — forward the original bytes untouched.
                }
            }

            this.forward(req, res, body);
        });
    }

    private forward(req: IncomingMessage, res: ServerResponse, body: Buffer): void {
        // IMPORTANT: the base must be the upstream ORIGIN, not the full baseUrl.
        // The CLI already placed the complete path into req.url
        // ("/v1/chat/completions", the Azure deployment path, "?api-version=").
        // Using the full baseUrl as the base would drop the "/v1" prefix.
        const target = new URL(req.url ?? "/", this.upstream.origin);

        const headers: OutgoingHttpHeaders = { ...req.headers };
        headers.host = target.host;
        // `null` is 4 bytes, `""` is 2, so a rewrite shrinks the body. The length
        // header must still be recomputed or the upstream would read a stale,
        // now-too-long byte count.
        headers["content-length"] = String(body.length);
        delete headers.connection;
        delete headers["transfer-encoding"];

        const onResponse = (upstreamRes: IncomingMessage): void => {
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
            // Pipe rather than buffer: SSE streams must stay live.
            upstreamRes.pipe(res);
        };

        const requestOptions: http.RequestOptions = {
            method: req.method,
            headers,
        };

        const upstreamReq = target.protocol === "https:"
            ? https.request(target, requestOptions, onResponse)
            : http.request(target, requestOptions, onResponse);

        upstreamReq.on("error", (error: Error) => {
            if (!res.headersSent) {
                res.writeHead(502, { "content-type": "application/json" });
            }
            res.end(JSON.stringify({
                error: {
                    message: `content-normalizer: upstream request failed: ${error.message}`,
                    upstream: this.upstreamBaseUrl,
                },
            }));
        });

        if (body.length > 0) upstreamReq.write(body);
        upstreamReq.end();
    }
}
