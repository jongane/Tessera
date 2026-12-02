import { Injectable } from '@nestjs/common';

export interface RunningSummary {
  // For the provider: aborted when the person stops, the AI is switched off
  // or the cap is reached.
  signal: AbortSignal;
  // Rejects when the AI is switched off, so a slow provider is not waited for.
  cut: Promise<never>;
  wasCut(): boolean;
  // Stops the AI service (the cap is reached).
  stop(): void;
  end(): void;
}

// The summaries being written right now, per project, in this process, so
// switching AI off can cut them at once.
@Injectable()
export class RunningSummaries {
  private readonly byProject = new Map<string, Set<AbortController>>();

  start(projectId: string, requestSignal: AbortSignal): RunningSummary {
    const cutter = new AbortController();
    const stopper = new AbortController();
    const set = this.byProject.get(projectId) ?? new Set<AbortController>();
    set.add(cutter);
    this.byProject.set(projectId, set);
    const cut = new Promise<never>((_, reject) => {
      cutter.signal.addEventListener('abort', () =>
        reject(new Error('AI was switched off')),
      );
    });
    // Nobody may be waiting for it when it rejects.
    cut.catch(() => undefined);
    return {
      signal: AbortSignal.any([requestSignal, cutter.signal, stopper.signal]),
      cut,
      wasCut: () => cutter.signal.aborted,
      stop: () => stopper.abort(),
      end: () => {
        set.delete(cutter);
        if (set.size === 0 && this.byProject.get(projectId) === set) {
          this.byProject.delete(projectId);
        }
      },
    };
  }

  // Cuts every summary of the project.
  cutAll(projectId: string): void {
    for (const cutter of this.byProject.get(projectId) ?? []) {
      cutter.abort();
    }
  }
}
