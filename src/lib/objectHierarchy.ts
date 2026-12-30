function parentIds(id: string): string[] {
  const parts = id.split(".");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("."));
}

/** Creates missing grouping objects without rewriting existing objects or values. */
export class ObjectHierarchy {
  private readonly groups = new Map<string, Promise<void>>();

  constructor(
    private readonly adapter: Pick<
      ioBroker.Adapter,
      "namespace" | "getAdapterObjectsAsync" | "setObjectNotExistsAsync"
    >,
  ) {}

  async ensureParents(id: string): Promise<void> {
    for (const parent of parentIds(id)) {
      await this.ensureGroup(parent);
    }
  }

  async ensureChannel(id: string, name: string, native = {}): Promise<void> {
    await this.ensureParents(id);
    await this.ensureGroup(id, name, native);
  }

  /**
   * Repair previously created nested objects even when the station is offline.
   * @param roots Station and system branches owned by this adapter.
   */
  async repairExisting(roots: ReadonlySet<string>): Promise<void> {
    const prefix = `${this.adapter.namespace}.`;
    const objects = await this.adapter.getAdapterObjectsAsync();
    const ids = new Set(
      Object.keys(objects)
        .filter((id) => id.startsWith(prefix))
        .map((id) => id.slice(prefix.length))
        .filter((id) => roots.has(id.split(".")[0])),
    );
    const parents = new Set([...ids].flatMap(parentIds));
    // Existing objects, including legacy state-valued parents, must not be
    // converted by this repair. Only absent ancestors may be created.
    for (const parent of parents) {
      if (ids.has(parent)) {
        this.groups.set(parent, Promise.resolve());
      } else {
        await this.ensureGroup(parent);
      }
    }
  }

  private async ensureGroup(
    id: string,
    name = id.split(".").pop() ?? id,
    native = {},
  ): Promise<void> {
    let pending = this.groups.get(id);
    if (!pending) {
      pending = this.adapter
        .setObjectNotExistsAsync(id, {
          type: "channel",
          common: {
            name: id.endsWith(".smart")
              ? "SMART"
              : id === "HyperBackup.tasks"
                ? "Tasks"
                : name,
          },
          native,
        })
        .then(() => undefined);
      this.groups.set(id, pending);
    }
    try {
      await pending;
    } catch (error) {
      if (this.groups.get(id) === pending) {
        this.groups.delete(id);
      }
      throw error;
    }
  }
}
