#!/usr/bin/env node
// Minimal App Store Connect API client for building and signing the iOS app
// on CI without Expo/EAS and without opening Xcode. Used by
// .github/workflows/ios-signing-setup.yml and ios-build-native.yml.
//
// Auth comes from an App Store Connect API key (Admin role):
//   ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH (path to the AuthKey_XXXX.p8 file)
//
// Commands:
//   create-certificate <csr.pem> <out.cer>
//       Create an Apple Distribution certificate from a CSR; writes the DER .cer.
//   ensure-bundle-ids <bundleId:CAP,CAP> [...]
//       Register each bundle ID if missing and enable the listed capabilities
//       (e.g. PUSH_NOTIFICATIONS, APP_GROUPS).
//   check-app <bundleId>
//       Fail with instructions if the App Store Connect app record is missing.
//   profiles <cert.pem> <outDir> <bundleId:CAP,CAP> [...]
//       ensure-bundle-ids, then (re)create an App Store provisioning profile per
//       bundle ID for the given distribution certificate. Writes
//       <outDir>/<bundleId>.mobileprovision and <outDir>/profiles.json.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// ASC_API_BASE only exists so the script can be tested against a local mock.
const API = process.env.ASC_API_BASE || 'https://api.appstoreconnect.apple.com';

function fail(msg) {
  console.error(`::error::${msg.replace(/\n/g, '%0A')}`);
  process.exit(1);
}

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

function token() {
  const { ASC_KEY_ID: kid, ASC_ISSUER_ID: iss, ASC_KEY_PATH: keyPath } = process.env;
  if (!kid || !iss || !keyPath) fail('ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_PATH must be set.');
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'ES256', kid, typ: 'JWT' }));
  // Apple rejects tokens that live longer than 20 minutes.
  const body = b64url(JSON.stringify({ iss, iat: now, exp: now + 15 * 60, aud: 'appstoreconnect-v1' }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), {
    key: fs.readFileSync(keyPath, 'utf8'),
    dsaEncoding: 'ieee-p1363',
  });
  return `${head}.${body}.${b64url(sig)}`;
}

async function api(method, urlPath, data) {
  const res = await fetch(API + urlPath, {
    method,
    headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
    body: data ? JSON.stringify({ data }) : undefined,
  });
  if (res.status === 204) return null;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const details = (json.errors || []).map((e) => `${e.title}: ${e.detail}`).join('\n') || res.statusText;
    const err = new Error(`${method} ${urlPath} failed (${res.status})\n${details}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

async function listAll(urlPath) {
  const out = [];
  let next = urlPath;
  while (next) {
    const page = await api('GET', next);
    out.push(...page.data);
    next = page.links?.next ? page.links.next.replace(API, '') : null;
  }
  return out;
}

function parseBundleSpecs(specs) {
  if (!specs.length) fail('Give at least one bundleId:CAPABILITY,... argument.');
  return specs.map((s) => {
    const [identifier, caps = ''] = s.split(':');
    return { identifier, capabilities: caps.split(',').filter(Boolean) };
  });
}

async function findBundleId(identifier) {
  const found = await listAll(`/v1/bundleIds?filter[identifier]=${encodeURIComponent(identifier)}&limit=200`);
  // The filter is a prefix match, so check for the exact identifier.
  return found.find((b) => b.attributes.identifier === identifier) || null;
}

async function ensureBundleIds(specs) {
  const result = {};
  for (const { identifier, capabilities } of parseBundleSpecs(specs)) {
    let bundle = await findBundleId(identifier);
    if (!bundle) {
      const name = identifier.replace(/[^A-Za-z0-9 ]/g, ' ').trim();
      bundle = (await api('POST', '/v1/bundleIds', {
        type: 'bundleIds',
        attributes: { identifier, name, platform: 'IOS' },
      })).data;
      console.log(`Registered App ID ${identifier}`);
    } else {
      console.log(`App ID ${identifier} already registered`);
    }
    const existing = (await listAll(`/v1/bundleIds/${bundle.id}/bundleIdCapabilities`)).map((c) => c.attributes.capabilityType);
    for (const cap of capabilities) {
      if (existing.includes(cap)) continue;
      await api('POST', '/v1/bundleIdCapabilities', {
        type: 'bundleIdCapabilities',
        attributes: { capabilityType: cap },
        relationships: { bundleId: { data: { type: 'bundleIds', id: bundle.id } } },
      });
      console.log(`  enabled ${cap} on ${identifier}`);
    }
    result[identifier] = bundle.id;
  }
  return result;
}

function normalizeSerial(s) {
  return s.replace(/^serial=/i, '').replace(/[^0-9a-f]/gi, '').replace(/^0+/, '').toUpperCase();
}

async function createCertificate(csrPath, outPath) {
  if (!csrPath || !outPath) fail('usage: create-certificate <csr.pem> <out.cer>');
  try {
    const cert = (await api('POST', '/v1/certificates', {
      type: 'certificates',
      attributes: { certificateType: 'DISTRIBUTION', csrContent: fs.readFileSync(csrPath, 'utf8') },
    })).data;
    fs.writeFileSync(outPath, Buffer.from(cert.attributes.certificateContent, 'base64'));
    console.log(`Created Apple Distribution certificate ${cert.attributes.name} (expires ${cert.attributes.expirationDate})`);
  } catch (err) {
    const certs = await listAll('/v1/certificates?filter[certificateType]=DISTRIBUTION&limit=200').catch(() => []);
    const list = certs.map((c) => `- ${c.attributes.name} (expires ${c.attributes.expirationDate})`).join('\n');
    fail(`${err.message}\n\nIf Apple says you already have the maximum number of distribution certificates, ` +
      `revoke one you no longer use at developer.apple.com > Certificates, then run this workflow again.\n` +
      `Existing Apple Distribution certificates:\n${list || '(none found)'}`);
  }
}

async function checkApp(bundleId) {
  if (!bundleId) fail('usage: check-app <bundleId>');
  const apps = await listAll(`/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}`);
  const app = apps.find((a) => a.attributes.bundleId === bundleId);
  if (!app) {
    fail(`No app with bundle ID ${bundleId} exists in App Store Connect yet, so there is nothing to upload to.\n` +
      `Create it once at appstoreconnect.apple.com > Apps > + > New App (platform iOS, bundle ID ${bundleId}), then run this workflow again.`);
  }
  console.log(`App Store Connect app found: ${app.attributes.name} (Apple ID ${app.id})`);
}

function plistValue(xml, key) {
  const m = xml.match(new RegExp(`<key>${key}</key>\\s*<(string|array)>([\\s\\S]*?)</\\1>`));
  if (!m) return null;
  return m[1] === 'array' ? [...m[2].matchAll(/<string>(.*?)<\/string>/g)].map((x) => x[1]) : m[2];
}

async function profiles(certPemPath, outDir, specs) {
  if (!certPemPath || !outDir) fail('usage: profiles <cert.pem> <outDir> <bundleId:CAP,...> [...]');
  const bundleIds = await ensureBundleIds(specs);

  const serial = normalizeSerial(new crypto.X509Certificate(fs.readFileSync(certPemPath)).serialNumber);
  const certs = await listAll('/v1/certificates?filter[certificateType]=DISTRIBUTION&limit=200');
  const cert = certs.find((c) => normalizeSerial(c.attributes.serialNumber) === serial);
  if (!cert) {
    fail('The certificate in IOS_DIST_CERT_P12 is not an active Apple Distribution certificate on this Apple team ' +
      '(it may have been revoked or expired). Run the "iOS signing setup" workflow again and update the IOS_DIST_CERT_P12 secret.');
  }

  fs.mkdirSync(outDir, { recursive: true });
  const summary = {};
  for (const [identifier, bundleDbId] of Object.entries(bundleIds)) {
    const name = `HC AppStore ${identifier}`;
    // Recreate the profile on every build so it always reflects the App ID's
    // current capabilities/App Groups and the current certificate.
    const old = await listAll(`/v1/profiles?filter[name]=${encodeURIComponent(name)}&limit=200`);
    for (const p of old.filter((p) => p.attributes.name === name)) {
      await api('DELETE', `/v1/profiles/${p.id}`);
    }
    const profile = (await api('POST', '/v1/profiles', {
      type: 'profiles',
      attributes: { name, profileType: 'IOS_APP_STORE' },
      relationships: {
        bundleId: { data: { type: 'bundleIds', id: bundleDbId } },
        certificates: { data: [{ type: 'certificates', id: cert.id }] },
      },
    })).data;
    const content = Buffer.from(profile.attributes.profileContent, 'base64');
    const file = path.join(outDir, `${identifier}.mobileprovision`);
    fs.writeFileSync(file, content);
    const xml = content.toString('latin1');
    summary[identifier] = {
      name,
      uuid: profile.attributes.uuid,
      file,
      teamId: plistValue(xml, 'TeamIdentifier')?.[0] ?? null,
      appGroups: plistValue(xml, 'com.apple.security.application-groups') ?? [],
    };
    console.log(`Created provisioning profile "${name}" (${profile.attributes.uuid})`);
  }
  fs.writeFileSync(path.join(outDir, 'profiles.json'), JSON.stringify(summary, null, 2));
}

const [cmd, ...args] = process.argv.slice(2);
const commands = {
  'create-certificate': () => createCertificate(args[0], args[1]),
  'ensure-bundle-ids': () => ensureBundleIds(args),
  'check-app': () => checkApp(args[0]),
  profiles: () => profiles(args[0], args[1], args.slice(2)),
};
if (!commands[cmd]) fail(`Unknown command "${cmd ?? ''}". Expected one of: ${Object.keys(commands).join(', ')}`);
commands[cmd]().catch((err) => fail(err.message));
