import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { indexWorkspace } from '../src/host/indexer/fileIndexer';
import { detectFrameworks, pythonManifestMentions } from '../src/host/indexer/frameworks';

describe('pythonManifestMentions', () => {
  it('finds packages in requirements.txt lines', () => {
    expect(pythonManifestMentions('fastapi>=0.115.5\nuvicorn[standard]\n', 'fastapi')).toBe(true);
    expect(pythonManifestMentions('FastAPI==0.1\n', 'fastapi')).toBe(true);
    expect(pythonManifestMentions('fastapi\n', 'fastapi')).toBe(true);
    expect(pythonManifestMentions('fastapi[all] ; python_version>"3.9"\n', 'fastapi')).toBe(true);
  });

  it('finds packages in pyproject.toml and Pipfile', () => {
    expect(pythonManifestMentions('dependencies = [\n  "fastapi>=0.100",\n]', 'fastapi')).toBe(true);
    expect(pythonManifestMentions('[packages]\ndjango = "*"\n', 'django')).toBe(true);
  });

  it("doesn't match other packages that contain the name", () => {
    expect(pythonManifestMentions('fastapi-users>=1\n', 'fastapi')).toBe(false);
    expect(pythonManifestMentions('flask-cors\n', 'flask')).toBe(false);
    expect(pythonManifestMentions('django-environ\n', 'django')).toBe(false);
    expect(pythonManifestMentions('name = "my-flask-app"\n', 'flask')).toBe(false);
  });
});

describe('detectFrameworks', () => {
  it('detects Django from manage.py when there is no requirements file', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codedra-fw-'));
    try {
      mkdirSync(path.join(root, 'site'));
      writeFileSync(
        path.join(root, 'site', 'manage.py'),
        "import os\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'site.settings')\nfrom django.core.management import execute_from_command_line\n",
      );
      const { manifests } = await indexWorkspace({ root });
      expect(await detectFrameworks(root, manifests)).toEqual({ supported: [], unsupported: ['django'] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('detects Express in the fixture app', async () => {
    const root = path.join(__dirname, '..', 'fixtures', 'express-app');
    const { manifests } = await indexWorkspace({ root });
    expect(await detectFrameworks(root, manifests)).toEqual({ supported: ['express'], unsupported: [] });
  });
});
