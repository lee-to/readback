import type { ReviewModel, ReviewProfile, ReviewProvider } from "./model";

export type ProjectFolder = { path: string; name: string };

export type ReviewProviders = { ids: ReviewProvider[]; preferred?: ReviewProfile; labels?: Record<string, string>; notice?: string };

export type ReadbackApi = {
  invoke<T>(command: string, args?: object): Promise<T>;
  reviewProviders?(project: string, threadId?: string): Promise<ReviewProviders>;
  reviewModels?(project: string, provider: ReviewProvider, threadId?: string): Promise<ReviewModel[]>;
  listProjectFolders?(): Promise<ProjectFolder[]>;
  chooseFolder?(): Promise<string | null>;
  listenProgress?(onMessage: (id: string, message: string) => void): Promise<() => void>;
  confirmDelete(message: string): Promise<boolean>;
};
