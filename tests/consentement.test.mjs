// Tests du panneau « Paramétrer vos choix » (consentement.js), dans Chromium.
// Chaque test part d'un navigateur vierge, sauf indication contraire.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { demarrerServeur, PAGES } from './helpers/serveur.mjs';
import { R2Memoire } from './helpers/r2-memoire.mjs';
import { VERSION_CONSENTEMENT } from './helpers/consentement.mjs';

const PHOTO = 'pub-b9b2e197a08243b4b99b5aa60909464c.r2.dev';
const MOIS = 30 * 864e5;

describe('panneau « Paramétrer vos choix »', { timeout: 90000 }, () => {
  let navigateur, serveur;
  before(async () => {
    navigateur = await chromium.launch();
    serveur = await demarrerServeur({ env: { FICHES: new R2Memoire() } });
  });
  after(async () => {
    await navigateur?.close();
    await serveur?.fermer();
  });

  // Contexte vierge ; garde la trace des domaines contactés (requêtes vers la photo bloquées en test).
  async function contexte(t) {
    const ctx = await navigateur.newContext();
    t.after(() => ctx.close());
    const hotes = [];
    ctx.on('request', r => hotes.push(new URL(r.url()).host));
    await ctx.route(`https://${PHOTO}/**`, r => r.fulfill({ status: 204 }));
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    const erreurs = [];
    page.on('pageerror', e => erreurs.push(e.message));
    return { ctx, page, hotes, erreurs };
  }
  const choix = page => page.evaluate(() => JSON.parse(localStorage.getItem('consentement')));
  const panneau = page => page.locator('dialog.consentement');
  // Le panneau n'est construit qu'au besoin : sans choix valide, ou à la demande.
  const estOuvert = page => page.evaluate(() => !!document.querySelector('dialog.consentement')?.open);

  it('premier écran sur chaque page ; rien d\'externe ni de stocké avant le choix', async t => {
    const { page, hotes, erreurs } = await contexte(t);
    for (const nom of PAGES) {
      await page.goto(`${serveur.adresse}/${nom}`, { waitUntil: 'networkidle' });
      assert.equal(await estOuvert(page), true, `${nom} : panneau ouvert`);
      assert.equal(await page.evaluate(() => localStorage.length), 0, `${nom} : rien de stocké`);
    }
    assert.deepEqual(hotes.filter(h => h !== new URL(serveur.adresse).host), [], 'aucun domaine tiers contacté');
    assert.deepEqual(erreurs, []);
  });

  it('premier écran : phrase courte, lien vers cookies.html, trois boutons identiques', async t => {
    const { page } = await contexte(t);
    await page.goto(`${serveur.adresse}/outils.html`);
    const ecran = panneau(page).locator('[data-ecran="accueil"]');
    assert.equal(await panneau(page).getByRole('heading').innerText(), 'Paramétrer vos choix');
    assert.equal(await ecran.locator('a').getAttribute('href'), 'cookies.html');
    const boutons = ecran.getByRole('button');
    assert.deepEqual(await boutons.allInnerTexts(), ['Tout refuser', 'Personnaliser', 'Tout accepter']);
    const styles = await boutons.evaluateAll(bs => bs.map(b => {
      const s = getComputedStyle(b), r = b.getBoundingClientRect();
      return [b.className, s.backgroundColor, s.color, s.fontSize, s.fontWeight, s.borderColor, s.padding, Math.round(r.height)].join('|');
    }));
    assert.equal(new Set(styles).size, 1, `boutons identiques : ${styles.join(' / ')}`);
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Tout refuser', 'focus dans le panneau');
  });

  it('Tout refuser : choix enregistré (version, date, limite à 6 mois), photo non chargée, bouton « Afficher l\'image »', async t => {
    const { page, hotes } = await contexte(t);
    await page.goto(`${serveur.adresse}/outils.html`);
    await page.getByRole('button', { name: 'Tout refuser' }).click();
    const c = await choix(page);
    assert.equal(c.version, VERSION_CONSENTEMENT);
    assert.deepEqual(c.choix, { 'contenus-externes': false });
    const ecart = Date.parse(c.expire) - Date.parse(c.date);
    assert.ok(ecart >= 181 * 864e5 && ecart <= 184 * 864e5, `6 mois : ${ecart / 864e5} jours`);
    assert.equal(await estOuvert(page), false);
    assert.equal(await page.locator('#photo-atelier img').count(), 0);
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await estOuvert(page), false, 'pas redemandé');
    assert.ok(!hotes.includes(PHOTO), 'photo jamais demandée');
    // Afficher l'image une fois, sans changer le choix enregistré.
    await page.getByRole('button', { name: 'Afficher l’image' }).click();
    await page.waitForSelector('#photo-atelier img');
    assert.ok(hotes.includes(PHOTO));
    assert.deepEqual((await choix(page)).choix, { 'contenus-externes': false });
  });

  it('touche Échap = tout refuser', async t => {
    const { page, hotes } = await contexte(t);
    await page.goto(`${serveur.adresse}/outils.html`);
    await page.keyboard.press('Escape');
    assert.deepEqual((await choix(page)).choix, { 'contenus-externes': false });
    assert.equal(await estOuvert(page), false);
    assert.ok(!hotes.includes(PHOTO));
  });

  it('Tout accepter : photo chargée, y compris aux visites suivantes', async t => {
    const { page, hotes } = await contexte(t);
    await page.goto(`${serveur.adresse}/outils.html`);
    assert.ok(!hotes.includes(PHOTO));
    await page.getByRole('button', { name: 'Tout accepter' }).click();
    await page.waitForSelector('#photo-atelier img');
    assert.ok(hotes.includes(PHOTO));
    hotes.length = 0;
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await estOuvert(page), false);
    assert.ok(hotes.includes(PHOTO));
    assert.equal(await page.locator('#photo-atelier img').getAttribute('alt'), 'Présentation du projet pendant l’atelier');
  });

  it('Personnaliser au clavier : interrupteur sur « non » au départ, Enregistrer mes choix', async t => {
    const { page, hotes } = await contexte(t);
    await page.goto(`${serveur.adresse}/outils.html`);
    await page.keyboard.press('Tab'); // Tout refuser → Personnaliser
    await page.keyboard.press('Enter');
    const inter = page.getByRole('switch', { name: 'Contenus externes' });
    assert.equal(await inter.getAttribute('aria-checked'), 'false');
    assert.equal(await inter.innerText(), 'Non');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('role')), 'switch');
    await page.keyboard.press('Space');
    assert.equal(await inter.getAttribute('aria-checked'), 'true');
    assert.equal(await inter.innerText(), 'Oui');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Enregistrer mes choix');
    await page.keyboard.press('Enter');
    assert.deepEqual((await choix(page)).choix, { 'contenus-externes': true });
    await page.waitForSelector('#photo-atelier img');
    assert.ok(hotes.includes(PHOTO));
  });

  it('version différente ou date dépassée : le choix est redemandé', async t => {
    const { ctx, page } = await contexte(t);
    const cas = {
      'ancienne version': { version: '2025-01-01', date: new Date().toISOString(), expire: new Date(Date.now() + MOIS).toISOString(), choix: { 'contenus-externes': true } },
      'date dépassée': { version: VERSION_CONSENTEMENT, date: new Date(Date.now() - 7 * MOIS).toISOString(), expire: new Date(Date.now() - 1000).toISOString(), choix: { 'contenus-externes': true } },
      'valeur illisible': '{pas du json'
    };
    for (const [titre, valeur] of Object.entries(cas)) {
      await page.goto(`${serveur.adresse}/index.html`);
      await page.evaluate(v => localStorage.setItem('consentement', typeof v === 'string' ? v : JSON.stringify(v)), valeur);
      await page.goto(`${serveur.adresse}/outils.html`);
      assert.equal(await estOuvert(page), true, titre);
      assert.equal(await page.locator('#photo-atelier img').count(), 0, `${titre} : photo non chargée`);
    }
    await ctx.clearCookies();
  });

  it('lien « Paramétrer vos choix » en bas de chaque page : rouvre le panneau', async t => {
    const { page } = await contexte(t);
    await page.goto(`${serveur.adresse}/index.html`);
    await page.getByRole('button', { name: 'Tout refuser' }).click();
    for (const nom of PAGES) {
      await page.goto(`${serveur.adresse}/${nom}`);
      assert.equal(await estOuvert(page), false, nom);
      await page.getByRole('navigation', { name: 'Pied de page' }).getByRole('link', { name: 'Paramétrer vos choix' }).click();
      assert.equal(await estOuvert(page), true, `${nom} : rouvert`);
      assert.ok(page.url().endsWith('/' + nom), `${nom} : pas de changement de page`);
      await page.keyboard.press('Escape');
    }
  });

  it('vidéo externe : remplacée par « Afficher la vidéo », rien ne se charge sans accord', async t => {
    const { ctx, page, hotes } = await contexte(t);
    await ctx.route('https://video.example/**', r => r.fulfill({ status: 204, body: '' }));
    await page.goto(`${serveur.adresse}/aide.html`);
    await page.keyboard.press('Escape');
    await page.evaluate(() => {
      document.querySelector('main').insertAdjacentHTML('afterbegin',
        '<div id="video-test" data-consentement="contenus-externes" data-type="video"><template><iframe src="https://video.example/v" title="Vidéo"></iframe></template></div>');
      window.consentement.appliquer();
    });
    assert.equal(await page.locator('#video-test iframe').count(), 0);
    assert.ok(!hotes.includes('video.example'));
    await page.getByRole('button', { name: 'Afficher la vidéo' }).click();
    await page.waitForSelector('#video-test iframe');
    assert.ok(hotes.includes('video.example'));
  });

  it('contrastes du panneau ≥ 4,5:1 en mode clair et sombre', async t => {
    for (const colorScheme of ['light', 'dark']) {
      const page = await navigateur.newPage({ colorScheme });
      t.after(() => page.close());
      await page.goto(`${serveur.adresse}/outils.html`);
      await page.getByRole('button', { name: 'Personnaliser' }).click();
      const defauts = await page.evaluate(() => {
        const rgb = c => c.match(/[\d.]+/g).map(Number);
        const lum = ([r, g, b]) => [r, g, b].map(v => v / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
        const fond = el => { for (let n = el; n; n = n.parentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if (c[3] === undefined || c[3] === 1) return c.slice(0, 3); } return [255, 255, 255]; };
        const res = [];
        const d = document.querySelector('dialog.consentement');
        // Les deux écrans et les deux états de l'interrupteur.
        const inter = d.querySelector('[role="switch"]');
        for (const etat of ['false', 'true']) {
          inter.setAttribute('aria-checked', etat);
          d.querySelectorAll('.consentement-ecran').forEach(e => { e.hidden = false; });
          const w = document.createTreeWalker(d, NodeFilter.SHOW_TEXT);
          for (let t = w.nextNode(); t; t = w.nextNode()) {
            if (!t.textContent.trim()) continue;
            const cs = getComputedStyle(t.parentElement);
            const a = lum(rgb(cs.color)), b = lum(fond(t.parentElement));
            const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
            if (ratio < 4.5) res.push(`« ${t.textContent.trim().slice(0, 25)} » ${ratio.toFixed(2)}`);
          }
        }
        return res;
      });
      assert.deepEqual(defauts, [], colorScheme);
    }
  });
});
