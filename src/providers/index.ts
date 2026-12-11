import { UserFacingError } from "../core/errors";
import type { ProviderContext, ProviderFactory, TransitProvider } from "../core/provider";
import type { Env } from "../env";
import { dbProviderFactory } from "./db";

/**
 * All known providers. To add a new one, implement `TransitProvider` in
 * src/providers/<id>/ and append its factory here (see README).
 */
export const PROVIDER_FACTORIES: ProviderFactory<Env>[] = [dbProviderFactory];

export interface ProviderStatus {
  id: string;
  name: string;
  configured: boolean;
  missingConfig: string[];
  isDefault: boolean;
}

/** Creates providers lazily per request, based on the Worker's configuration. */
export class ProviderRegistry {
  private readonly instances = new Map<string, TransitProvider>();

  constructor(
    private readonly env: Env,
    private readonly ctx: ProviderContext,
    private readonly factories: ProviderFactory<Env>[] = PROVIDER_FACTORIES,
  ) {}

  get defaultId(): string {
    return this.env.DEFAULT_PROVIDER || this.factories[0]?.id || "db";
  }

  ids(): string[] {
    return this.factories.map((f) => f.id);
  }

  status(): ProviderStatus[] {
    return this.factories.map((f) => {
      const missing = f.missingConfig(this.env);
      return {
        id: f.id,
        name: f.name,
        configured: missing.length === 0,
        missingConfig: missing,
        isDefault: f.id === this.defaultId,
      };
    });
  }

  get(id?: string): TransitProvider {
    const providerId = id?.trim().toLowerCase() || this.defaultId;
    const cached = this.instances.get(providerId);
    if (cached) return cached;

    const factory = this.factories.find((f) => f.id === providerId);
    if (!factory) {
      throw new UserFacingError(
        `Unbekannter Anbieter "${providerId}". Verfügbar: ${this.ids().join(", ")}.`,
      );
    }
    const missing = factory.missingConfig(this.env);
    if (missing.length > 0) {
      throw new UserFacingError(
        `Anbieter "${factory.name}" ist nicht konfiguriert – fehlende Secrets: ${missing.join(", ")}. ` +
          `Setzen mit: npx wrangler secret put ${missing[0]} (siehe README).`,
      );
    }
    const provider = factory.create(this.env, this.ctx);
    this.instances.set(providerId, provider);
    return provider;
  }
}
