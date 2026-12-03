/** Built-in starting structures. Word templates the user imports are stored in the database instead. */
import fs from 'node:fs';

const bib = JSON.parse(fs.readFileSync(new URL('./templates/bib.json', import.meta.url), 'utf8'));

const sec = (title, guidance = '', children = []) => ({ title, guidance, children });

export const BUILTIN_TEMPLATES = [
  {
    id: 'imrad',
    name: 'Research article (IMRaD)',
    paperType: 'research article',
    tree: [
      sec('Abstract', 'Problem, method, main result, implication. No citations.'),
      sec('Introduction', 'Context, gap, contribution.', [sec('Background'), sec('Gap in the literature'), sec('Contributions')]),
      sec('Methods', '', [sec('Data'), sec('Approach'), sec('Evaluation')]),
      sec('Results', '', [sec('Main results'), sec('Ablations and analysis')]),
      sec('Discussion', '', [sec('Interpretation'), sec('Limitations')]),
      sec('Conclusion'),
      sec('References'),
    ],
  },
  {
    id: 'scoping-review',
    name: 'Scoping review (PRISMA-ScR)',
    paperType: 'scoping review',
    citationStyle: 'journal style',
    tree: [
      sec('Abstract', 'Structured summary: objectives, eligibility, sources, charting, results, conclusions.'),
      sec('Introduction', '', [sec('Rationale', 'Why a scoping review, in the context of what is known.'), sec('Objectives', 'Review questions with population, concept and context.')]),
      sec('Methods', '', [
        sec('Protocol and registration'), sec('Eligibility criteria'), sec('Information sources'), sec('Search strategy'),
        sec('Selection of sources of evidence'), sec('Data charting process'), sec('Data items'), sec('Synthesis of results'),
      ]),
      sec('Results', '', [sec('Selection of sources (flow diagram)'), sec('Characteristics of sources'), sec('Results of individual sources'), sec('Synthesis of results')]),
      sec('Discussion', '', [sec('Summary of evidence'), sec('Limitations'), sec('Conclusions')]),
      sec('Funding'),
      sec('References'),
    ],
  },
  {
    id: 'review-article',
    name: 'Narrative review article',
    paperType: 'review article',
    tree: [sec('Abstract'), sec('Introduction'), sec('Scope and search approach'), sec('Thematic sections', 'One subsection per theme.'), sec('Open challenges'), sec('Conclusion'), sec('References')],
  },
  { id: 'blank', name: 'Blank (add your own sections)', paperType: '', tree: [] },
  { id: 'bib', ...bib },
];
