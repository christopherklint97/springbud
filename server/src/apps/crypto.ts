// Encryption at rest for app tokens and client secrets: AES-256-GCM with a key from the
// environment (SECRETS_KEY, 32 random bytes, base64 or hex). Every value is bound to where it
// is stored (associated data), so a ciphertext copied to another row or field does not decrypt.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";

export class SecretBoxError extends Error {}

export class SecretBox {
	private readonly key: Buffer;

	constructor(key: Buffer) {
		if (key.length !== 32)
			throw new SecretBoxError("SECRETS_KEY must be 32 bytes");
		this.key = key;
	}

	/** Parses SECRETS_KEY: 64 hex characters or base64 of 32 bytes. */
	static fromEnv(value: string): SecretBox | null {
		const v = value.trim();
		if (!v) return null;
		const key = /^[0-9a-f]{64}$/i.test(v)
			? Buffer.from(v, "hex")
			: Buffer.from(v, "base64");
		return new SecretBox(key);
	}

	seal(plain: string, context: string): string {
		const iv = randomBytes(12);
		const c = createCipheriv("aes-256-gcm", this.key, iv);
		c.setAAD(Buffer.from(context, "utf8"));
		const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
		return `${VERSION}:${Buffer.concat([iv, body, c.getAuthTag()]).toString("base64")}`;
	}

	open(sealed: string, context: string): string {
		const [version, data] = sealed.split(":", 2);
		if (version !== VERSION || !data)
			throw new SecretBoxError("unknown format");
		const raw = Buffer.from(data, "base64");
		if (raw.length < 28) throw new SecretBoxError("truncated");
		const d = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
		d.setAAD(Buffer.from(context, "utf8"));
		d.setAuthTag(raw.subarray(raw.length - 16));
		try {
			return Buffer.concat([
				d.update(raw.subarray(12, raw.length - 16)),
				d.final(),
			]).toString("utf8");
		} catch {
			throw new SecretBoxError("cannot decrypt (wrong key or tampered)");
		}
	}

	sealJson(value: unknown, context: string): string {
		return this.seal(JSON.stringify(value), context);
	}

	openJson<T>(sealed: string, context: string): T {
		return JSON.parse(this.open(sealed, context)) as T;
	}
}
