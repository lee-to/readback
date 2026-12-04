export type ProjectFolder = { path: string; name: string };

export type ReadbackApi = {
  invoke<T>(command: string, args?: object): Promise<T>;
  listProjectFolders?(): Promise<ProjectFolder[]>;
  chooseFolder?(): Promise<string | null>;
  listenProgress?(onMessage: (id: string, message: string) => void): Promise<() => void>;
  confirmDelete(message: string): Promise<boolean>;
};
