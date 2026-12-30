export type App = {
  id: string;
  container?: string;
  name: string;
  icon?: string;
  url: string;
};

export type AppStatus = {
  id: string;
  state: string;
};

export type MemoryPressure = 'normal' | 'warning' | 'critical';

export type CpuTimes = {
  busy: number;
  total: number;
};

export type SystemInfo = {
  cpu: number | null;
  temperature: number | null;
  ram: {
    used: number;
    total: number;
    pressure?: MemoryPressure | null;
  } | null;
  storage: Array<{
    mount: string;
    used: number;
    total: number;
  }> | null;
};
