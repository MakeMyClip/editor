import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FFMPEG_PATH_ENV } from '../src/ffmpeg/run.js';
import { WHISPER_MODEL_ENV, WHISPER_PATH_ENV } from '../src/transcribe/whisper.js';

const read = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as Record<string, unknown>;

const pkg = read('../package.json') as {
  name: string;
  mcpName: string;
  homepage: string;
  dependencies: Record<string, string>;
};
const server = read('../server.json') as {
  name: string;
  description: string;
  repository: { url: string };
  packages: {
    registryType: string;
    identifier: string;
    packageArguments: { value: string }[];
    environmentVariables: { name: string; value?: string; isRequired?: boolean }[];
  }[];
};

describe('MCP Registry server.json', () => {
  it('matches the mcpName the registry checks on npm, case included', () => {
    expect(server.name).toBe('io.github.MakeMyClip/editor');
    expect(pkg.mcpName).toBe(server.name);
  });

  it('fits the registry limits and points at this repo', () => {
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.repository.url).toBe(pkg.homepage);
  });

  it('runs `npx @makemyclip/editor mcp` with the env the server reads', () => {
    const [npm, ...rest] = server.packages;
    expect(rest).toEqual([]);
    expect(npm?.registryType).toBe('npm');
    expect(npm?.identifier).toBe(pkg.name);
    expect(npm?.packageArguments.map((a) => a.value)).toEqual(['mcp']);
    const settings = npm?.environmentVariables.filter((e) => e.value === undefined);
    expect(settings?.map((e) => e.name).sort()).toEqual(
      ['MAKEMYCLIP_WORKSPACE', FFMPEG_PATH_ENV, WHISPER_MODEL_ENV, WHISPER_PATH_ENV].sort(),
    );
  });

  // Some clients read a missing isRequired as true and ask the user for a value.
  it('marks every variable as optional', () => {
    const required = server.packages[0]?.environmentVariables.filter((e) => e.isRequired !== false);
    expect(required).toEqual([]);
  });

  // A variable, not `--allow-scripts` in runtimeArguments: a client that puts
  // those after the package name would pass the flag to `clip`, which then exits.
  it('lets npm 12 run the install script that downloads FFmpeg', () => {
    const fixed = server.packages[0]?.environmentVariables.filter((e) => e.value !== undefined);
    expect(fixed).toEqual([
      expect.objectContaining({ name: 'npm_config_allow_scripts', value: 'ffmpeg-static' }),
    ]);
    expect(pkg.dependencies).toHaveProperty('ffmpeg-static');
  });
});
