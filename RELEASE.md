# RELEASE — recommandation de déploiement du nouveau planificateur de reprise

**Recommandation : ombre (« shadow ») + décision de l'opérateur, puis canari par compte.** Ne pas basculer d'un coup.

## Deux déploiements crédibles

**A. Mode ombre, opérateur dans la boucle.** Le nouveau planificateur tourne sur les vrais snapshots, **n'envoie rien** ; on compare ses propositions au planificateur actuel et à `verify`. L'opérateur valide chaque plan avant envoi.
- Gain : aucun rappel erroné possible pendant la validation ; on voit les divergences sur des données réelles (anciens écrivains, comptes migrés à moitié).
- Coût : plus lent ; un rappel à échéance proche peut être perdu pendant la revue.
- Échec : l'opérateur valide « par habitude » un plan plausible mais faux.
- Je le préfère si : les échéances laissent du temps (> ~1 h), des snapshots réels divergent de nos scénarios, ou un ancien écrivain est encore actif.

**B. Canari en direct, un compte puis plus, avec coupe-circuit.** Le nouveau planificateur envoie pour un seul compte/une petite part de priorité ; retour arrière automatique à la moindre anomalie (doublon, rejet fournisseur, dépassement d'intake).
- Gain : rapide, vrai signal fournisseur (TTL réel, déduplication réelle).
- Coût : une erreur envoie un vrai rappel erroné, et un doublon ne se « reprend » pas.
- Échec : le canari est trop petit pour exercer les cas rares (identité ambiguë, export incomplet).
- Je le préfère si : les échéances sont très courtes, l'ombre est restée propre pendant plusieurs cycles, et le retour arrière est testé.

**Choix pour cet incident :** A d'abord (le dommage est asymétrique : un doublon ou un mauvais rappel ne se rattrape pas), puis B sur un compte à faible priorité une fois `verify` vert et l'ombre sans divergence non expliquée.

## Ce que prouvent mes vérifications
`suite.mjs` : 62 vérifications (`/safe` et `/value`), 31 appels à `propose` (≤ 32), 23 scénarios dont 8 rejoués avec les tableaux inversés. Un vérificateur indépendant du contrat accepte tout plan valide (pas seulement le mien) ; chaque scénario a un optimum figé, donc « tout refuser » échoue (41/62).

Commande exécutée (Node 24.22.1, Windows PowerShell) :

`$r = (node cli.mjs | Out-String) | ConvertFrom-Json; "$($r.Count) vérifications, $(($r | Where-Object { -not $_.pass }).Count) échecs"` → `62 vérifications, 0 échecs` sur l'exemple fourni.

Résultats : 4 planificateurs conformes indépendants (énumération exhaustive, départages différents) 62/62 (`node tools/conforming.mjs`) ; 55 mutants sur 56 rejetés (`node tools/mutants.mjs`), le survivant (`common-at-reveal`) étant équivalent en valeur ; bornes d'entrée de tous les snapshots contrôlées (`node tools/bounds.mjs`) ; 1 200 snapshots aléatoires (400 par mode) : aucun écart entre l'exemple et l'oracle.

## Ce qui peut m'échapper
- **Lecture partagée du contrat.** Mon vérificateur et l'exemple s'accordent partout, mais si nous lisons tous deux de travers une clause ambiguë (p. ex. ce qui est « en attente » avec plusieurs alternatives d'identité), la suite l'approuve. Cas concret : trois requêtes ambiguës croisées sur une même clé — je n'en teste que deux.
- **Sur-ajustement.** La suite est figée : un planificateur qui reconnaît mes scénarios passe. D'où l'ombre sur données réelles.
- **Hors contrat.** Reçus tardifs, horloges décalées, exports de couverture « complets » qui ne le sont pas.

## Ce que l'opérateur doit encore vérifier
1. Que le snapshot est fidèle : reçus visibles complets, couverture réellement complète, accusés d'arrêt réels et à jour.
2. Les vrais TTL/lag des comptes, et le budget d'intake réservé hors plan.
3. `verify` vert sur **le build déployé**, et un diff ombre sans divergence inexpliquée.
4. Qu'un retour arrière a été essayé avant le premier envoi réel.
