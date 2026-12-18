// src/services/installMarker.js: the install marker, a file in the app's document directory
// (expo-file-system, mocked with an in-memory directory). Spec 11 section 4.2.
const fs = require('fs');
const path = require('path');

jest.mock('expo-file-system/legacy', () => {
  const files = new Map();
  return {
    __esModule: true, // `import * as` then sees this object itself, so a test can change documentDirectory
    __files: files,
    documentDirectory: 'file:///app/Documents/',
    getInfoAsync: jest.fn(async (uri) => ({ exists: files.has(uri), isDirectory: false, uri })),
    writeAsStringAsync: jest.fn(async (uri, contents) => { files.set(uri, contents); }),
  };
});

const FileSystem = require('expo-file-system/legacy');
const { INSTALL_MARKER_FILE, hasInstallMarker, writeInstallMarker } = require('../../../mobile/src/services/installMarker');

const MARKER_URI = `file:///app/Documents/${INSTALL_MARKER_FILE}`;

describe('install marker', () => {
  const originalDir = FileSystem.documentDirectory;
  beforeEach(() => {
    FileSystem.__files.clear();
    jest.clearAllMocks();
    FileSystem.documentDirectory = originalDir;
  });

  it('is absent on a fresh install, present once written', async () => {
    await expect(hasInstallMarker()).resolves.toBe(false);
    await writeInstallMarker();
    await expect(hasInstallMarker()).resolves.toBe(true);
    expect(FileSystem.getInfoAsync).toHaveBeenCalledWith(MARKER_URI);
    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(MARKER_URI, '1');
  });

  it('lives in the document directory and holds a constant, no secret', async () => {
    await writeInstallMarker();
    expect([...FileSystem.__files.entries()]).toEqual([[MARKER_URI, '1']]);
  });

  it('rejects when the file system cannot answer, so the caller can treat it as absent', async () => {
    FileSystem.getInfoAsync.mockRejectedValueOnce(new Error('I/O error'));
    await expect(hasInstallMarker()).rejects.toThrow('I/O error');
    FileSystem.getInfoAsync.mockResolvedValueOnce(undefined);
    await expect(hasInstallMarker()).rejects.toThrow('unexpected file info');
  });

  it('rejects without a document directory (e.g. a platform without one)', async () => {
    FileSystem.documentDirectory = null;
    await expect(hasInstallMarker()).rejects.toThrow('no document directory');
    await expect(writeInstallMarker()).rejects.toThrow('no document directory');
    expect(FileSystem.getInfoAsync).not.toHaveBeenCalled();
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
  });

  it('propagates a refused write', async () => {
    FileSystem.writeAsStringAsync.mockRejectedValueOnce(new Error('disk full'));
    await expect(writeInstallMarker()).rejects.toThrow('disk full');
  });
});

describe('install marker storage (spec 11 4.2 b)', () => {
  it('never uses the Keychain or expo-secure-store, and expo-file-system is a declared dependency', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../../mobile/src/services/installMarker.js'), 'utf8');
    expect(source).not.toMatch(/(from|require\()\s*['"]expo-secure-store['"]/);
    expect(source).toMatch(/from 'expo-file-system\/legacy'/);
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../mobile/package.json'), 'utf8'));
    expect(Object.keys(pkg.dependencies)).toContain('expo-file-system');
  });
});
