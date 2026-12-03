// Choix « Paramétrer vos choix » déjà enregistré, pour les tests qui ne portent pas sur le panneau
// (sinon le panneau, modal, s'ouvre au chargement et bloque la page).
export const VERSION_CONSENTEMENT = '2026-12-03';

export async function choixDejaFait(cible, choix = { 'contenus-externes': false }) {
  await cible.addInitScript(([version, valeurs]) => {
    if (!localStorage.getItem('consentement')) {
      localStorage.setItem('consentement', JSON.stringify({
        version, date: new Date().toISOString(),
        expire: new Date(Date.now() + 30 * 864e5).toISOString(), choix: valeurs
      }));
    }
  }, [VERSION_CONSENTEMENT, choix]);
}
