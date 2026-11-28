const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Obfuscator = require('javascript-obfuscator');

const rootDir = __dirname;
const publicDir = path.join(rootDir, 'public');
const distDir = path.join(rootDir, 'dist');
const assetsDir = path.join(distDir, 'assets');
const privateDir = path.join(rootDir, 'build-private');

function readRequired(filePath) {
    if (!fs.existsSync(filePath)) {
        throw new Error(`Arquivo obrigatório não encontrado: ${filePath}`);
    }
    return fs.readFileSync(filePath, 'utf8');
}

function stripExportKeywords(code) {
    return code.replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, '');
}

function stripLocalImports(code) {
    return code.replace(/^import\s+[\s\S]*?from\s+['"]\.\/(?:api|clinical-client)\.js['"];?\s*\n?/gm, '');
}

function buildPublicBundleRaw(basePublicDir = publicDir) {
    const apiJs = readRequired(path.join(basePublicDir, 'js', 'api.js'));
    const authPublicJs = readRequired(path.join(basePublicDir, 'js', 'auth-public.js'));
    return [
        "'use strict';",
        '(function () {',
        stripExportKeywords(apiJs),
        stripLocalImports(authPublicJs),
        '})();'
    ].join('\n\n');
}

function buildWorkspaceBundleRaw(basePublicDir = publicDir) {
    const clinicalJs = readRequired(path.join(basePublicDir, 'js', 'clinical-client.js'));
    const apiJs = readRequired(path.join(basePublicDir, 'js', 'api.js'));
    const appJs = readRequired(path.join(basePublicDir, 'js', 'app.js'));
    return [
        "'use strict';",
        '(function () {',
        stripExportKeywords(clinicalJs),
        stripExportKeywords(apiJs),
        stripLocalImports(appJs),
        '})();'
    ].join('\n\n');
}

function minifyCss(cssContent) {
    return cssContent
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\s+/g, ' ')
        .replace(/\s*([\{\}:;,])\s*/g, '$1')
        .trim();
}

function minifyHtml(htmlContent) {
    return htmlContent
        .replace(/<!--(?!\[if)[\s\S]*?-->/g, '')
        .replace(/>\s+</g, '><')
        .trim();
}

function shortHash(text) {
    return crypto.createHash('sha256').update(text).digest('hex').slice(0, 10);
}

function obfuscateCode(rawCode, label, domainLock = []) {
    new vm.Script(rawCode, { filename: `${label}.bundle.js` });
    const options = {
        compact: true,
        controlFlowFlattening: true,
        controlFlowFlatteningThreshold: 0.4,
        deadCodeInjection: true,
        deadCodeInjectionThreshold: 0.2,
        debugProtection: process.env.TOMPED_DEBUG_LOCK === 'true',
        disableConsoleOutput: false,
        identifierNamesGenerator: 'hexadecimal',
        renameGlobals: true,
        renameProperties: false,
        selfDefending: true,
        splitStrings: true,
        splitStringsChunkLength: 8,
        stringArray: true,
        stringArrayEncoding: ['rc4'],
        stringArrayRotate: true,
        stringArrayShuffle: true,
        stringArrayThreshold: 0.8,
        transformObjectKeys: false
    };
    if (domainLock.length > 0) {
        options.domainLock = domainLock;
    }
    const result = Obfuscator.obfuscate(rawCode, options).getObfuscatedCode();
    new vm.Script(result, { filename: `${label}.obf.js` });
    return result;
}

function build() {
    console.log('🏗️ Iniciando build separado (Público leve em dist/ + Área Logada protegida em build-private/)...');

    const domainLockRaw = String(process.env.TOMPED_DOMAIN_LOCK || '').trim();
    const domainLock = domainLockRaw
        ? domainLockRaw.split(',').map((d) => d.trim()).filter(Boolean)
        : [];
    if (domainLock.length > 0) {
        console.log(`🔒 Domain Lock ativado para: ${domainLock.join(', ')}`);
    }

    const publicHtmlSrc = readRequired(path.join(publicDir, 'index.html'));
    const workspaceHtmlSrc = readRequired(path.join(publicDir, 'workspace.html'));
    const cssSource = readRequired(path.join(publicDir, 'css', 'style.css'));

    const publicJsRaw = buildPublicBundleRaw(publicDir);
    const workspaceJsRaw = buildWorkspaceBundleRaw(publicDir);

    console.log('🛡️ Ofuscando bundle público (login) e bundle clínico privado...');
    const authObfJs = obfuscateCode(publicJsRaw, 'auth', domainLock);
    const workspaceObfJs = obfuscateCode(workspaceJsRaw, 'workspace', domainLock);

    const minifiedCss = minifyCss(cssSource);
    const authJsName = `auth.${shortHash(authObfJs)}.js`;
    const cssFileName = `tomped.${shortHash(minifiedCss)}.css`;
    const workspaceVersion = shortHash(workspaceObfJs);
    const workspaceJsName = `workspace.${workspaceVersion}.js`;

    fs.rmSync(distDir, { recursive: true, force: true });
    fs.rmSync(privateDir, { recursive: true, force: true });
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.mkdirSync(privateDir, { recursive: true });

    // 1. Escreve SOMENTE shell público leve em dist/
    fs.writeFileSync(path.join(assetsDir, authJsName), authObfJs, 'utf8');
    fs.writeFileSync(path.join(assetsDir, cssFileName), minifiedCss, 'utf8');

    let distHtml = publicHtmlSrc
        .replace(/<link rel="stylesheet" href="\/css\/style\.css">/, `<link rel="stylesheet" href="/assets/${cssFileName}">`)
        .replace(/<script type="module" src="\/js\/auth-public\.js"><\/script>/, `<script defer src="/assets/${authJsName}"></script>`);
    distHtml = minifyHtml(distHtml);
    fs.writeFileSync(path.join(distDir, 'index.html'), distHtml, 'utf8');

    for (const staticFile of ['icon.png', 'pix.jpeg', 'manifest.webmanifest']) {
        const srcPath = path.join(publicDir, staticFile);
        if (fs.existsSync(srcPath)) {
            fs.copyFileSync(srcPath, path.join(distDir, staticFile));
        }
    }

    const swTemplate = readRequired(path.join(publicDir, 'sw.js'));
    const distSw = swTemplate
        .replace(/const CACHE_NAME = '[^']+';/, `const CACHE_NAME = 'tomped-shell-${shortHash(authJsName)}';`)
        .replace(
            /const STATIC_ASSETS = \[[\s\S]*?\];/,
            `const STATIC_ASSETS = ['/', '/index.html', '/assets/${cssFileName}', '/assets/${authJsName}', '/icon.png'];`
        );
    fs.writeFileSync(path.join(distDir, 'sw.js'), distSw, 'utf8');

    // 2. Escreve área autenticada exclusivamente em build-private/ (fora da raiz pública)
    const minifiedWorkspaceHtml = minifyHtml(workspaceHtmlSrc);
    fs.writeFileSync(path.join(privateDir, 'workspace.html'), minifiedWorkspaceHtml, 'utf8');
    fs.writeFileSync(path.join(privateDir, workspaceJsName), workspaceObfJs, 'utf8');
    fs.writeFileSync(
        path.join(privateDir, 'meta.json'),
        JSON.stringify({ bundleVersion: workspaceVersion, workspaceJsFile: workspaceJsName }, null, 2),
        'utf8'
    );

    console.log('✅ Build concluído com separação público/autenticado:');
    console.log(`   • Público dist/index.html: ${Math.round(distHtml.length / 1024)} KB`);
    console.log(`   • JS público (login): /assets/${authJsName} (${Math.round(authObfJs.length / 1024)} KB)`);
    console.log(`   • CSS minificado: /assets/${cssFileName} (${Math.round(minifiedCss.length / 1024)} KB)`);
    console.log(`   • HTML autenticado privado: build-private/workspace.html (${Math.round(minifiedWorkspaceHtml.length / 1024)} KB)`);
    console.log(`   • JS clínico privado (ofuscado): build-private/${workspaceJsName} (${Math.round(workspaceObfJs.length / 1024)} KB)`);
}

if (require.main === module) {
    build();
}

module.exports = {
    build,
    buildPublicBundleRaw,
    buildWorkspaceBundleRaw
};
