import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { readdir, readFile, statfs } from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';
import type { CpuTimes, MemoryPressure, SystemInfo } from './types.ts';

const execFileAsync = promisify(execFile);
const HOST_PROC = '/host/proc';
const HOST_ROOTFS = '/host/rootfs';
const HWMON = '/sys/class/hwmon';
const CPU_SENSOR = /^(coretemp|k10temp|(cpu|soc|package).*_thermal)$/;
const MACOS_MEMORY_PRESSURE = new Map<number, MemoryPressure>([
  [1, 'normal'],
  [2, 'warning'],
  [4, 'critical'],
]);

// Detect if host paths are mounted (i.e. running in a container)
const useHostProc = fs.existsSync(HOST_PROC);
const useHostRootfs = fs.existsSync(HOST_ROOTFS);

const CPU_SAMPLE_INTERVAL = 5000;
const CPU_SAMPLE_COUNT = 12;

const cpuSamples: CpuTimes[] = [];

sampleCpuTimes();
setInterval(sampleCpuTimes, CPU_SAMPLE_INTERVAL);

export async function getSystemInfo(): Promise<SystemInfo> {
  const [cpu, temperature, ram, storage] = await Promise.all([
    getCpuUsage(),
    getCpuTemperature(),
    getRamUsage(),
    getDiskUsage(),
  ]);

  return { cpu, temperature, ram, storage };
}

async function sampleCpuTimes() {
  const times = await getCpuTimes();

  if (!times) {
    return;
  }

  cpuSamples.push(times);

  if (cpuSamples.length > CPU_SAMPLE_COUNT) {
    cpuSamples.shift();
  }
}

async function getCpuUsage() {
  const start = cpuSamples.at(0);
  const end = await getCpuTimes();

  if (!start || !end) {
    return null;
  }

  const busy = end.busy - start.busy;
  const total = end.total - start.total;

  return total > 0 && busy >= 0 && busy <= total ? (busy / total) * 100 : null;
}

async function getCpuTimes(): Promise<CpuTimes | null> {
  if (useHostProc || process.platform === 'linux') {
    const proc = useHostProc ? HOST_PROC : '/proc';

    try {
      const stat = await readFile(`${proc}/stat`, 'utf-8');
      const [user, nice, system, idle, wait, irq, softirq, steal] = stat
        .split(/\s+/, 9)
        .slice(1)
        .map(Number);

      const busy = user + nice + system + irq + softirq;

      return { busy, total: busy + idle + wait + steal };
    } catch {
      return null;
    }
  }

  let busy = 0;
  let idle = 0;

  for (const { times } of os.cpus()) {
    busy += times.user + times.nice + times.sys + times.irq;
    idle += times.idle;
  }

  return { busy, total: busy + idle };
}

async function getCpuTemperature() {
  try {
    const temperatures: number[] = [];

    for (const device of await readdir(HWMON)) {
      const path = `${HWMON}/${device}`;
      const name = (await readFile(`${path}/name`, 'utf-8')).trim();

      if (!CPU_SENSOR.test(name)) {
        continue;
      }

      const files = await readdir(path);

      let inputs = files.filter((file) => /^temp\d+_input$/.test(file));

      if (name === 'k10temp') {
        // FIXME: Some AMD CPUs add an offset of up to 27°C to the first sensor.
        // and the second sensor has the real temperature.
        inputs = inputs.includes('temp2_input')
          ? ['temp2_input']
          : ['temp1_input'];
      }

      for (const input of inputs) {
        const value = await readFile(`${path}/${input}`, 'utf-8');

        temperatures.push(Number(value) / 1000);
      }
    }

    return temperatures.length ? Math.max(...temperatures) : null;
  } catch {
    return null;
  }
}

async function getRamUsage() {
  if (useHostProc) {
    return getHostRamUsage();
  }

  const total = os.totalmem();

  if (!total) {
    return null;
  }

  const ram = { used: total - os.freemem(), total };

  if (process.platform !== 'darwin') {
    return ram;
  }

  try {
    const { stdout } = await execFileAsync('/usr/sbin/sysctl', [
      '-n',
      'kern.memorystatus_vm_pressure_level',
    ]);

    return {
      ...ram,
      pressure: MACOS_MEMORY_PRESSURE.get(Number(stdout)) ?? null,
    };
  } catch {
    return { ...ram, pressure: null };
  }
}

async function getHostRamUsage() {
  try {
    const meminfo = await readFile(`${HOST_PROC}/meminfo`, 'utf-8');
    const values = new Map<string, number>();

    for (const line of meminfo.split('\n')) {
      const match = line.match(/^(\w+):\s+(\d+)/);

      if (match) {
        values.set(match[1], Number(match[2]) * 1024); // kB → bytes
      }
    }

    const total = values.get('MemTotal') ?? 0;
    const available = values.get('MemAvailable') ?? values.get('MemFree');

    if (!total || available == null) {
      return null;
    }

    return { used: total - available, total };
  } catch {
    return null;
  }
}

// Filesystem types that are virtual/pseudo and should not be reported as disks
const VIRTUAL_FS_TYPES = new Set([
  'autofs',
  'binfmt_misc',
  'cgroup',
  'cgroup2',
  'configfs',
  'debugfs',
  'devpts',
  'devtmpfs',
  'efivarfs',
  'fusectl',
  'hugetlbfs',
  'mqueue',
  'nsfs',
  'overlay',
  'proc',
  'pstore',
  'rpc_pipefs',
  'securityfs',
  'squashfs',
  'sysfs',
  'tmpfs',
  'tracefs',
]);

async function getDiskUsage() {
  const mounts = await getMountPoints();

  const disks = await Promise.all(
    mounts.map(async (mount) => {
      try {
        const path = useHostRootfs ? `${HOST_ROOTFS}${mount}` : mount;
        const stats = await statfs(path);
        const total = stats.blocks * stats.bsize;

        if (!total) {
          return null;
        }

        return {
          mount,
          used: (stats.blocks - stats.bfree) * stats.bsize,
          total,
        };
      } catch {
        return null;
      }
    })
  );

  const result = disks.filter((disk) => disk != null);

  return result.length ? result : null;
}

async function readMountPoints(path: string) {
  const content = await readFile(path, 'utf-8');
  const mounts = new Map<string, { device: string; source: string }>();

  for (const line of content.split('\n')) {
    const [fields, filesystem] = line.split(' - ');

    if (!filesystem) {
      continue;
    }

    const [, , device, , target] = fields.split(' ');
    const [type, source] = filesystem.split(' ');

    if (VIRTUAL_FS_TYPES.has(type)) {
      continue;
    }

    const mount = target.replace(/\\([0-7]{3})/g, (_, octal) =>
      String.fromCharCode(parseInt(octal, 8))
    );

    mounts.set(mount, { device, source });
  }

  return mounts;
}

async function getMountPoints() {
  if (process.platform !== 'linux') {
    return ['/'];
  }

  try {
    const local = await readMountPoints('/proc/self/mountinfo');

    // Read PID 1's mounts to get the host's root mount namespace.
    // /host/proc/self/mountinfo gives the container's mount namespace.
    const mounts = useHostRootfs
      ? await readMountPoints(`${HOST_PROC}/1/mountinfo`)
      : local;
    const byDevice = new Map<string, string>();

    for (const [mount, { device, source }] of mounts) {
      if (/^\/(boot|snap)(\/|$)/.test(mount)) {
        continue;
      }

      if (useHostRootfs) {
        const path = mount === '/' ? HOST_ROOTFS : `${HOST_ROOTFS}${mount}`;

        if (local.get(path)?.device !== device) {
          continue;
        }
      }

      // Keep the shortest mount path per device to dedup bind mounts
      const key = source.startsWith('/dev/') ? source : device;
      const existing = byDevice.get(key);

      if (!existing || mount.length < existing.length) {
        byDevice.set(key, mount);
      }
    }

    return [...byDevice.values()];
  } catch {
    return [];
  }
}
