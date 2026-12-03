// Panneau « Paramétrer vos choix » : consentement aux contenus externes, sans outil tiers.
//
// - Un contenu externe (image, vidéo…) est écrit dans un <template> à l'intérieur d'un élément
//   data-consentement="<usage>" : le navigateur ne charge rien tant qu'il n'est pas inséré.
// - Il n'est inséré qu'après un « oui » pour son usage. Sinon, un bouton « Afficher l'image »
//   ou « Afficher la vidéo » permet de l'afficher pour cette fois, sans enregistrer de choix.
// - Le choix est gardé dans le localStorage (clé « consentement ») avec la version du panneau,
//   la date du choix et une date limite à 6 mois. Version différente ou date dépassée : on redemande.
(() => {
  const VERSION = '2026-12-03';
  const CLE = 'consentement';
  const DUREE_MOIS = 6;
  const USAGES = [
    {
      id: 'contenus-externes',
      nom: 'Contenus externes',
      description: 'Photo de l’atelier et vidéos hébergées sur d’autres sites. Les afficher transmet votre adresse IP à ces sites.'
    }
  ];
  const LIBELLES = { image: 'Afficher l’image', video: 'Afficher la vidéo' };

  function lire() {
    try {
      const c = JSON.parse(localStorage.getItem(CLE));
      const valide = c && c.version === VERSION && c.choix && typeof c.choix === 'object' && Date.parse(c.expire) > Date.now();
      return valide ? c : null;
    } catch (e) {
      return null;
    }
  }

  function enregistrer(choix) {
    const date = new Date();
    const expire = new Date(date);
    expire.setMonth(expire.getMonth() + DUREE_MOIS);
    const c = { version: VERSION, date: date.toISOString(), expire: expire.toISOString(), choix };
    try {
      localStorage.setItem(CLE, JSON.stringify(c));
    } catch (e) {
      // Stockage indisponible (navigation privée stricte…) : le choix vaut pour cette page seulement.
    }
    return c;
  }

  const tous = valeur => Object.fromEntries(USAGES.map(u => [u.id, valeur]));

  // Insère les contenus dont l'usage est accepté ; ailleurs, propose un bouton pour les afficher.
  function appliquer(c) {
    document.querySelectorAll('[data-consentement]').forEach(bloc => {
      const modele = bloc.querySelector(':scope > template');
      if (!modele || bloc.dataset.consentementCharge) return;
      const charger = () => {
        bloc.querySelector(':scope > .consentement-afficher')?.remove();
        bloc.append(modele.content.cloneNode(true));
        bloc.dataset.consentementCharge = 'oui';
      };
      if (c && c.choix[bloc.dataset.consentement] === true) return charger();
      if (!bloc.querySelector(':scope > .consentement-afficher')) {
        const bouton = document.createElement('button');
        bouton.type = 'button';
        bouton.className = 'consentement-bouton consentement-afficher';
        bouton.textContent = LIBELLES[bloc.dataset.type] || 'Afficher le contenu';
        bouton.addEventListener('click', charger);
        bloc.append(bouton);
      }
    });
  }

  // --- Panneau ---

  let panneau;

  function element(tag, props = {}, enfants = []) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k in n) n[k] = v;
      else n.setAttribute(k, v);
    }
    n.append(...enfants);
    return n;
  }

  function construire() {
    const titre = element('h2', { id: 'consentement-titre', textContent: 'Paramétrer vos choix' });
    const bouton = (texte, action) => {
      const b = element('button', { type: 'button', className: 'consentement-bouton', textContent: texte });
      b.addEventListener('click', action);
      return b;
    };

    const accueil = element('div', { className: 'consentement-ecran', 'data-ecran': 'accueil' }, [
      element('p', {}, [
        'Ce site peut afficher des contenus hébergés ailleurs, qui transmettent votre adresse IP à ces sites. Ils restent bloqués tant que vous ne les acceptez pas. ',
        element('a', { href: 'cookies.html', textContent: 'En savoir plus sur les cookies et contenus externes' })
      ]),
      element('div', { className: 'consentement-actions' }, [
        bouton('Tout refuser', () => valider(tous(false))),
        bouton('Personnaliser', () => montrer('personnaliser')),
        bouton('Tout accepter', () => valider(tous(true)))
      ])
    ]);

    const lignes = USAGES.map(u => {
      const interrupteur = element('button', {
        type: 'button', role: 'switch', className: 'consentement-interrupteur',
        'aria-checked': 'false', 'aria-labelledby': `usage-${u.id}-nom`, 'aria-describedby': `usage-${u.id}-description`,
        'data-usage': u.id
      }, [element('span', { 'aria-hidden': 'true', textContent: 'Non' })]);
      interrupteur.addEventListener('click', () => basculer(interrupteur, interrupteur.getAttribute('aria-checked') !== 'true'));
      return element('li', { className: 'consentement-usage' }, [
        element('div', {}, [
          element('p', { id: `usage-${u.id}-nom`, className: 'consentement-usage-nom', textContent: u.nom }),
          element('p', { id: `usage-${u.id}-description`, textContent: u.description })
        ]),
        interrupteur
      ]);
    });

    const personnaliser = element('div', { className: 'consentement-ecran', 'data-ecran': 'personnaliser', hidden: true }, [
      element('ul', { className: 'consentement-usages' }, lignes),
      element('div', { className: 'consentement-actions' }, [
        bouton('Enregistrer mes choix', () => {
          const choix = {};
          panneau.querySelectorAll('[role="switch"]').forEach(s => { choix[s.dataset.usage] = s.getAttribute('aria-checked') === 'true'; });
          valider(choix);
        })
      ])
    ]);

    panneau = element('dialog', { className: 'consentement', 'aria-labelledby': 'consentement-titre' }, [titre, accueil, personnaliser]);
    // Échap = tout refuser.
    panneau.addEventListener('cancel', e => {
      e.preventDefault();
      valider(tous(false));
    });
    document.body.append(panneau);
  }

  function basculer(interrupteur, oui) {
    interrupteur.setAttribute('aria-checked', String(oui));
    interrupteur.firstChild.textContent = oui ? 'Oui' : 'Non';
  }

  function montrer(ecran) {
    panneau.querySelectorAll('.consentement-ecran').forEach(e => { e.hidden = e.dataset.ecran !== ecran; });
    if (ecran === 'personnaliser') {
      const c = lire();
      panneau.querySelectorAll('[role="switch"]').forEach(s => basculer(s, !!(c && c.choix[s.dataset.usage] === true)));
      panneau.querySelector('[role="switch"]').focus();
    } else {
      panneau.querySelector('[data-ecran="accueil"] .consentement-bouton').focus();
    }
  }

  function ouvrir() {
    if (!panneau) construire();
    if (!panneau.open) panneau.showModal();
    montrer('accueil');
  }

  function valider(choix) {
    const c = enregistrer(choix);
    panneau.close();
    appliquer(c);
  }

  function demarrer() {
    const c = lire();
    appliquer(c);
    if (!c) ouvrir();
    document.addEventListener('click', e => {
      const lien = e.target.closest('[data-ouvrir-consentement]');
      if (!lien) return;
      e.preventDefault();
      ouvrir();
    });
  }

  window.consentement = { ouvrir, appliquer: () => appliquer(lire()) };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', demarrer);
  else demarrer();
})();
