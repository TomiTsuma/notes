import { create } from 'zustand';

const defaultPaperUrl = new URL('../../2512.02667v1_Graph_VQ-Transformer__GVT___Fast_and_Accurate_Molecular_Gene.pdf', import.meta.url).href;
const defaultPaperId = 'clio-default-paper';

const calculateNextStreak = (currentStreak: number, lastActiveDate: string, today: string): number => {
  if (lastActiveDate === today) return currentStreak;

  const lastDate = new Date(lastActiveDate);
  const todayDate = new Date(today);

  // Calculate difference in days
  const diffTime = Math.abs(todayDate.getTime() - lastDate.getTime());
  const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));

  if (diffDays === 1) {
    return currentStreak + 1;
  } else {
    return 1; // Reset to 1 if gap is more than 1 day
  }
};

export type ToolType = 'pen' | 'pencil' | 'highlighter' | 'text' | 'eraser' | 'sticky' | 'select' | 'ruler';

export interface TextElement {
  id: string;
  x: number;
  y: number;
  text: string;
  type: 'text' | 'sticky';
}

export type Point = [number, number, number];

export interface Stroke {
  points: Point[];
  color: string;
  size: number;
  tool: 'pen' | 'highlighter' | 'ruler';
}

export interface Paper {
  id: string;
  title: string;
  authors: string;
  arxivId?: string;
  doi?: string;
}

/** A paper on a project's reading list (added by hand or through the Chlio MCP `paper_add` tool). */
export type ReadingStatus = 'to-read' | 'reading' | 'read';
export interface ReadingItem {
  id: string;
  projectId: string | null;
  title: string;
  authors: string;
  year?: number;
  venue?: string;
  url?: string;
  doi?: string;
  arxivId?: string;
  abstract?: string;
  source?: string; // database it was found in (arXiv, OpenAlex, PubMed, ...)
  tags?: string[];
  notes?: string;
  status: ReadingStatus;
  addedAt: string;
}

export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
}

export interface Tag {
  id: string;
  name: string;
  color?: string;
  createdAt: string;
}

export interface NotebookMeta {
  pageWidth: number;
  pageHeight: number;
  lineSpacing: number;
  lineColor: string;
  marginColor: string;
}

export interface NoteFile {
  id: string;
  name: string;
  type: string;
  folderId: string | null;
  dataUrl?: string;
  projectId?: string | null;
  remotePath?: string;
  tags?: string[];
  serverStored?: boolean;
  notebookPageIds?: string[];
  notebookMeta?: NotebookMeta;
}

export interface SmartNoteSection {
  status: 'idle' | 'loading' | 'done' | 'error';
  content: string;
}

interface DocumentAnnotations {
  strokes: Stroke[];
  textElements: TextElement[];
  smartNotes?: Record<string, SmartNoteSection>;
}

export type { DocumentAnnotations };

export interface Project {
  id: string;
  name: string;
  description: string;
  color: string;
  createdAt: string;
  jiraKey?: string;
  jiraId?: string;
  jiraUrl?: string;
  isJira?: boolean;
}

export interface TaskComment {
  id: string;
  author: string;
  body: string;
  created: string;
}

export interface KanbanTask {
  id: string;
  projectId: string;
  title: string;
  description: string;
  status: 'todo' | 'inprogress' | 'review' | 'done';
  priority: 'low' | 'medium' | 'high';
  dueDate?: string;
  createdAt: string;
  jiraKey?: string;
  jiraUrl?: string;
  jiraStatusName?: string;
  comments?: TaskComment[];
}

export type CalendarViewMode = 'day' | 'week' | 'month';

export interface CalendarEvent {
  id: string;
  title: string;
  description: string;
  date: string;
  startTime: string;
  endTime: string;
  projectId: string | null;
  color?: string;
  completed?: boolean;
  createdAt: string;
  source?: 'clio' | 'google' | 'ics';
  googleEventId?: string;
  htmlLink?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
}

export interface DailyTodo {
  id: string;
  text: string;
  dueTime?: string; // "HH:MM"
  completed: boolean;
  date: string; // "YYYY-MM-DD"
  createdAt: string;
}

export interface UserStreak {
  streakCount: number;
  lastActiveDate: string;
  totalTasksCompleted: number;
  totalNotesCreated: number;
}

export type MindMapNodeType = 'idea' | 'sticky' | 'paper' | 'point';

export interface MindMapNode {
  id: string;
  type: MindMapNodeType;
  x: number;
  y: number;
  width?: number;
  height?: number;
  title: string;
  content: string;
  color: string;
  linkedFileId?: string;
  linkedPaperTitle?: string;
  linkedPaperAuthors?: string;
  linkedPage?: number;
  snippetDataUrl?: string;
}

export interface MindMapEdge {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  label?: string;
  color?: string;
  style?: 'solid' | 'dashed';
}

export interface MindMapBoard {
  id: string;
  name: string;
  projectId?: string | null;
  nodes: MindMapNode[];
  edges: MindMapEdge[];
  strokes: Stroke[];
  updatedAt: string;
}

export interface AppState {
  activeTool: ToolType;
  brushColor: string;
  brushSize: number;
  focusedTextId: string | null;
  
  folders: Folder[];
  files: NoteFile[];
  activeDocumentId: string | null;
  annotations: Record<string, DocumentAnnotations>;
  
  papers: Paper[];
  readingList: ReadingItem[];
  tags: Tag[];
  tagSearchQuery: string;
  nextcloudUrl: string;
  nextcloudUsername: string;
  nextcloudConnected: boolean;
  nextcloudStatus: 'idle' | 'connecting' | 'connected' | 'failed';
  nextcloudError: string | null;
  nextcloudPapersPath: string;
  nextcloudSyncPath: string;

  isRecording: boolean;
  showRightPanel: boolean;

  activeView: 'home' | 'projects' | 'kanban' | 'calendar' | 'canvas' | 'nextcloud' | 'mindmap' | 'reviews' | 'writing';
  selectedProjectId: string | null;
  currentBackground: string;
  theme: 'light' | 'dark';
  calendarViewMode: CalendarViewMode;
  selectedCalendarDate: string;
  projects: Project[];
  kanbanTasks: KanbanTask[];
  calendarEvents: CalendarEvent[];
  chatHistory: Record<string, ChatMessage[]>;
  userStreak: UserStreak;
  mindMapBoards: MindMapBoard[];
  activeMindMapId: string | null;

  palmRejection: boolean;
  markerStraightMode: boolean;
  dailyTodos: DailyTodo[];
  redoStrokes: Record<string, Stroke[]>;
  splitViewMode: 'none' | 'mindmap' | 'notebook';
  targetPdfPage: { docId: string; page: number; ts: number } | null;
  authUser: { uid: string; email: string; name: string; photoURL?: string; provider?: string } | null;
  triggerExportPdf: number;

  setActiveTool: (tool: ToolType) => void;
  setBrushColor: (color: string) => void;
  setBrushSize: (size: number) => void;
  togglePalmRejection: () => void;
  setMarkerStraightMode: (enabled: boolean) => void;
  toggleMarkerStraightMode: () => void;
  setSplitViewMode: (mode: 'none' | 'mindmap' | 'notebook') => void;
  setTargetPdfPage: (target: { docId: string; page: number } | null) => void;
  setAuthUser: (user: { uid: string; email: string; name: string; photoURL?: string; provider?: string } | null) => void;
  requestExportPdf: () => void;
  addDailyTodo: (todo: DailyTodo) => void;
  toggleDailyTodo: (id: string) => void;
  deleteDailyTodo: (id: string) => void;
  updateDailyTodo: (id: string, text: string, dueTime?: string) => void;
  
  addFolder: (folder: Folder) => void;
  addFile: (file: NoteFile) => void;
  deleteFolder: (id: string) => void;
  deleteFile: (id: string) => void;
  updateFolder: (id: string, name: string) => void;
  updateFile: (id: string, updated: Partial<NoteFile>) => void;
  setActiveDocument: (id: string | null) => void;
  setFocusedTextId: (id: string | null) => void;
  setNextcloudConfig: (url: string, username: string) => void;
  setNextcloudConnectionState: (connected: boolean, status: 'idle' | 'connecting' | 'connected' | 'failed', error?: string | null) => void;
  setNextcloudPaths: (papersPath: string, syncPath: string) => void;
  addTag: (tag: Tag) => void;
  updateTag: (id: string, updated: Partial<Tag>) => void;
  deleteTag: (id: string) => void;
  setFileTags: (fileId: string, tagIds: string[]) => void;
  setTagSearchQuery: (query: string) => void;
  setCalendarViewMode: (mode: CalendarViewMode) => void;
  setSelectedCalendarDate: (date: string) => void;

  toggleRecording: () => void;
  toggleRightPanel: () => void;
  undo: () => void;
  redo: () => void;
  translateStrokes: (docId: string, strokeIndices: number[], dx: number, dy: number) => void;

  setStrokes: (docId: string, strokesFn: (prev: Stroke[]) => Stroke[]) => void;
  addTextElement: (docId: string, element: TextElement) => void;
  updateTextElement: (docId: string, textId: string, text: string) => void;
  deleteTextElement: (docId: string, textId: string) => void;
  updateTextElementPosition: (docId: string, textId: string, x: number, y: number) => void;
  clearAnnotations: (docId: string) => void;

  addNotebook: (name: string, projectId?: string | null, folderId?: string | null, remotePath?: string) => string;
  addNotebookPage: (notebookId: string) => void;
  deleteNotebookPage: (notebookId: string, pageId: string) => void;

  setSmartNoteStatus: (docId: string, section: string, status: 'idle' | 'loading' | 'done' | 'error', content?: string) => void;

  // New Productivity Actions
  setActiveView: (view: 'home' | 'projects' | 'kanban' | 'calendar' | 'canvas' | 'nextcloud' | 'mindmap' | 'reviews' | 'writing') => void;
  setActiveMindMapId: (id: string | null) => void;
  addMindMapBoard: (board: MindMapBoard) => void;
  updateMindMapBoard: (id: string, updated: Partial<MindMapBoard>) => void;
  deleteMindMapBoard: (id: string) => void;
  setSelectedProjectId: (id: string | null) => void;
  addProject: (project: Project) => void;
  updateReadingItem: (id: string, patch: Partial<ReadingItem>) => void;
  removeReadingItem: (id: string) => void;
  deleteProject: (id: string) => void;
  updateProject: (id: string, project: Partial<Project>) => void;
  mergeJiraProjects: (projects: { id: string; key: string; name: string; avatarUrl?: string }[], host?: string) => void;
  addKanbanTask: (task: KanbanTask) => void;
  updateKanbanTask: (id: string, task: Partial<KanbanTask>) => void;
  deleteKanbanTask: (id: string) => void;
  mergeJiraTasks: (tasks: KanbanTask[]) => void;
  addTaskComment: (taskId: string, comment: TaskComment) => void;
  addCalendarEvent: (event: CalendarEvent) => void;
  updateCalendarEvent: (id: string, event: Partial<CalendarEvent>) => void;
  deleteCalendarEvent: (id: string) => void;
  mergeExternalEvents: (events: CalendarEvent[], source: 'google' | 'ics') => void;
  addChatMessage: (docOrProjId: string, message: ChatMessage) => void;
  clearChatHistory: (docOrProjId: string) => void;
  rotateBackground: () => void;
  toggleTheme: () => void;
  updateStreak: (streak: Partial<UserStreak>) => void;
  associateFileToProject: (fileId: string, projectId: string | null) => void;
}

export function getPersistedSnapshot(state: AppState): Record<string, unknown> {
  return {
    activeTool: state.activeTool,
    brushColor: state.brushColor,
    brushSize: state.brushSize,
    folders: state.folders,
    files: state.files.map((f) => {
      const file = { ...f };
      if (file.serverStored && file.dataUrl?.startsWith('/api/files/')) {
        const { dataUrl: _, ...rest } = file;
        return rest;
      }
      return file;
    }),
    activeDocumentId: state.activeDocumentId,
    annotations: state.annotations,
    papers: state.papers,
    readingList: state.readingList,
    tags: state.tags,
    tagSearchQuery: state.tagSearchQuery,
    nextcloudUrl: state.nextcloudUrl,
    nextcloudUsername: state.nextcloudUsername,
    nextcloudPapersPath: state.nextcloudPapersPath,
    nextcloudSyncPath: state.nextcloudSyncPath,
    isRecording: state.isRecording,
    showRightPanel: state.showRightPanel,
    activeView: state.activeView,
    selectedProjectId: state.selectedProjectId,
    currentBackground: state.currentBackground,
    palmRejection: state.palmRejection,
    markerStraightMode: state.markerStraightMode,
    dailyTodos: state.dailyTodos,
    theme: state.theme,
    calendarViewMode: state.calendarViewMode,
    projects: state.projects,
    kanbanTasks: state.kanbanTasks,
    calendarEvents: state.calendarEvents,
    chatHistory: state.chatHistory,
    userStreak: state.userStreak,
    mindMapBoards: state.mindMapBoards,
    activeMindMapId: state.activeMindMapId,
  };
}

export const useAppStore = create<AppState>()((set) => ({
      activeTool: 'pen',
      brushColor: '#1c1c1e',
      brushSize: 4,
      palmRejection: true,
      markerStraightMode: false,
      dailyTodos: [],
      redoStrokes: {},
      splitViewMode: 'none',
      targetPdfPage: null,
      authUser: null,
      triggerExportPdf: 0,
      focusedTextId: null,
      
      folders: [],
      files: [
        {
          id: defaultPaperId,
          name: '2512.02667v1_Graph_VQ-Transformer__GVT___Fast_and_Accurate_Molecular_Gene.pdf',
          type: 'pdf',
          folderId: null,
          dataUrl: defaultPaperUrl,
          projectId: 'proj-1'
        }
      ],
      activeDocumentId: defaultPaperId,
      annotations: {},
      isRecording: false,
      showRightPanel: true,
      readingList: [],
      
      papers: [
        { id: '1', title: 'Attention Is All You Need', authors: 'Vaswani et al.' },
        { id: '2', title: 'ResNet: Deep Residual Learning for Image Recognition', authors: 'He et al.' },
      ],
      tags: [],
      tagSearchQuery: '',
      nextcloudUrl: import.meta.env.VITE_NEXTCLOUD_URL || '',
      nextcloudUsername: import.meta.env.VITE_NEXTCLOUD_USERNAME || '',
      nextcloudConnected: false,
      nextcloudStatus: 'idle',
      nextcloudError: null,
      nextcloudPapersPath: '/',
      nextcloudSyncPath: '/Chlio',

      activeView: 'home',
      selectedProjectId: null,
      currentBackground: '/bkg1.jpeg',
      theme: 'light',
      calendarViewMode: 'day',
      selectedCalendarDate: new Date().toISOString().split('T')[0],
      projects: [
        { id: 'proj-1', name: 'Molecular Gene Research', description: 'Exploring Graph VQ-Transformer methods', color: '#0a7aff', createdAt: new Date().toISOString() },
        { id: 'proj-2', name: 'Deep Learning Studies', description: 'Investigating standard architectures like Attention and ResNet', color: '#34c759', createdAt: new Date().toISOString() }
      ],
      kanbanTasks: [
        { id: 'task-1', projectId: 'proj-1', title: 'Extract PDF Smart Notes', description: 'Complete smart summaries for the Gene paper.', status: 'inprogress', priority: 'high', dueDate: new Date().toISOString().split('T')[0], createdAt: new Date().toISOString() },
        { id: 'task-2', projectId: 'proj-1', title: 'Review GVT Architecture', description: 'Analyze Graph VQ-Transformer structural layers.', status: 'todo', priority: 'medium', dueDate: new Date().toISOString().split('T')[0], createdAt: new Date().toISOString() },
        { id: 'task-3', projectId: 'proj-2', title: 'Replicate ResNet', description: 'Implement a ResNet50 in PyTorch.', status: 'done', priority: 'low', dueDate: new Date().toISOString().split('T')[0], createdAt: new Date().toISOString() }
      ],
      calendarEvents: [
        { id: 'ev-1', title: 'Weekly Project Review', description: 'Going over deep learning summaries', date: new Date().toISOString().split('T')[0], startTime: '10:00', endTime: '11:30', projectId: 'proj-2', color: '#a8c5ff', completed: false, createdAt: new Date().toISOString() }
      ],
      chatHistory: {},
      userStreak: {
        streakCount: 0,
        lastActiveDate: new Date().toISOString().split('T')[0],
        totalTasksCompleted: 0,
        totalNotesCreated: 0
      },
      activeMindMapId: 'board-1',
      mindMapBoards: [
        {
          id: 'board-1',
          name: 'Research Synthesis & Literature Map',
          projectId: 'proj-1',
          updatedAt: new Date().toISOString(),
          nodes: [
            {
              id: 'mm-1',
              type: 'idea',
              x: 420,
              y: 260,
              width: 260,
              title: 'Core Research Question',
              content: 'How do discrete latent representations improve molecular graph generation accuracy & speed?',
              color: 'sky',
            },
            {
              id: 'mm-2',
              type: 'paper',
              x: 80,
              y: 120,
              width: 270,
              title: 'Graph VQ-Transformer (GVT)',
              content: 'Vector-quantized graph autoencoder paired with autoregressive transformer prior.',
              color: 'rose',
              linkedFileId: defaultPaperId,
              linkedPaperTitle: '2512.02667v1_Graph_VQ-Transformer__GVT___Fast_and_Accurate_Molecular_Gene.pdf',
              linkedPaperAuthors: 'arXiv:2512.02667',
            },
            {
              id: 'mm-3',
              type: 'sticky',
              x: 800,
              y: 130,
              width: 220,
              title: 'Key Hypothesis',
              content: '• Quantized codebook prevents posterior collapse\n• Order-invariant node tokenization\n• 10x faster sampling than diffusion',
              color: 'amber',
            },
            {
              id: 'mm-4',
              type: 'idea',
              x: 800,
              y: 380,
              width: 250,
              title: 'Ablation Experiments',
              content: 'Compare codebook sizes (K = 512 vs 2048) on QM9 and ZINC-250k benchmarks.',
              color: 'sage',
            },
            {
              id: 'mm-5',
              type: 'point',
              x: 110,
              y: 410,
              width: 240,
              title: 'Baseline Comparison',
              content: 'Contrast against Attention Is All You Need & Graph Diffusion baselines.',
              color: 'lilac',
              linkedPaperTitle: 'Attention Is All You Need',
              linkedPaperAuthors: 'Vaswani et al.',
            },
          ],
          edges: [
            { id: 'edge-1', fromNodeId: 'mm-2', toNodeId: 'mm-1', label: 'foundational paper', color: '#0a7aff', style: 'solid' },
            { id: 'edge-2', fromNodeId: 'mm-1', toNodeId: 'mm-3', label: 'hypothesizes', color: '#f59e0b', style: 'solid' },
            { id: 'edge-3', fromNodeId: 'mm-1', toNodeId: 'mm-4', label: 'validates via', color: '#10b981', style: 'solid' },
            { id: 'edge-4', fromNodeId: 'mm-5', toNodeId: 'mm-1', label: 'prior work', color: '#8b5cf6', style: 'dashed' },
          ],
          strokes: [],
        },
      ],

      setActiveTool: (tool) => set({ activeTool: tool }),
      setBrushColor: (color) => set({ brushColor: color }),
      setBrushSize: (size) => set({ brushSize: size }),
      togglePalmRejection: () => set(state => ({ palmRejection: !state.palmRejection })),
      setMarkerStraightMode: (enabled) => set({ markerStraightMode: enabled }),
      toggleMarkerStraightMode: () => set(state => ({ markerStraightMode: !state.markerStraightMode })),
      setSplitViewMode: (mode) => set({ splitViewMode: mode }),
      setTargetPdfPage: (target) => set({ targetPdfPage: target ? { ...target, ts: Date.now() } : null }),
      setAuthUser: (user) => set({ authUser: user }),
      requestExportPdf: () => set(state => ({ triggerExportPdf: state.triggerExportPdf + 1 })),
      addDailyTodo: (todo) => set(state => ({ dailyTodos: [...state.dailyTodos, todo] })),
      toggleDailyTodo: (id) => set(state => ({
        dailyTodos: state.dailyTodos.map(t => t.id === id ? { ...t, completed: !t.completed } : t)
      })),
      deleteDailyTodo: (id) => set(state => ({ dailyTodos: state.dailyTodos.filter(t => t.id !== id) })),
      updateDailyTodo: (id, text, dueTime) => set(state => ({
        dailyTodos: state.dailyTodos.map(t => t.id === id ? { ...t, text, dueTime } : t)
      })),
      
      addFolder: (folder) => set(state => ({ folders: [...state.folders, folder] })),
      addFile: (file) => set(state => {
        const nextActive = file.id;
        const totalNotes = state.userStreak.totalNotesCreated + 1;
        const today = new Date().toISOString().split('T')[0];
        const streak = calculateNextStreak(state.userStreak.streakCount, state.userStreak.lastActiveDate, today);
        return {
          files: [...state.files, file],
          activeDocumentId: nextActive,
          activeView: 'canvas',
          userStreak: {
            ...state.userStreak,
            totalNotesCreated: totalNotes,
            lastActiveDate: today,
            streakCount: streak
          }
        };
      }),
      deleteFolder: (id) => set(state => ({ folders: state.folders.filter(f => f.id !== id) })),
      deleteFile: (id) => set(state => ({ files: state.files.filter(f => f.id !== id), activeDocumentId: state.activeDocumentId === id ? null : state.activeDocumentId })),
      updateFolder: (id, name) => set(state => ({ folders: state.folders.map(f => f.id === id ? { ...f, name } : f) })),
      updateFile: (id, updated) => set(state => ({ files: state.files.map(f => f.id === id ? { ...f, ...updated } : f) })),
      setActiveDocument: (id) => set({ activeDocumentId: id, activeView: id ? 'canvas' : 'home' }),
      setFocusedTextId: (id) => set({ focusedTextId: id }),
      setNextcloudConfig: (url, username) => set({ nextcloudUrl: url, nextcloudUsername: username }),
      setNextcloudConnectionState: (connected, status, error) => set({ nextcloudConnected: connected, nextcloudStatus: status, nextcloudError: error || null }),
      setNextcloudPaths: (papersPath, syncPath) => set({ nextcloudPapersPath: papersPath, nextcloudSyncPath: syncPath }),
      addTag: (tag) => set(state => ({ tags: [...state.tags, tag] })),
      updateTag: (id, updated) => set(state => ({ tags: state.tags.map(t => t.id === id ? { ...t, ...updated } : t) })),
      deleteTag: (id) => set(state => ({
        tags: state.tags.filter(t => t.id !== id),
        files: state.files.map(f => ({ ...f, tags: (f.tags || []).filter(tid => tid !== id) }))
      })),
      setFileTags: (fileId, tagIds) => set(state => ({
        files: state.files.map(f => f.id === fileId ? { ...f, tags: tagIds } : f)
      })),
      setTagSearchQuery: (query) => set({ tagSearchQuery: query }),
      setCalendarViewMode: (mode) => set({ calendarViewMode: mode }),
      setSelectedCalendarDate: (date) => set({ selectedCalendarDate: date }),

      toggleRecording: () => set(state => ({ isRecording: !state.isRecording })),
      toggleRightPanel: () => set(state => ({ showRightPanel: !state.showRightPanel })),
      undo: () => set(state => {
        if (!state.activeDocumentId) return state;
        const docId = state.activeDocumentId;
        const docAnn = state.annotations[docId];
        if (!docAnn || docAnn.strokes.length === 0) return state;
        const popped = docAnn.strokes[docAnn.strokes.length - 1];
        const prevRedo = state.redoStrokes[docId] || [];
        return {
          annotations: {
            ...state.annotations,
            [docId]: { ...docAnn, strokes: docAnn.strokes.slice(0, -1) }
          },
          redoStrokes: {
            ...state.redoStrokes,
            [docId]: [...prevRedo, popped]
          }
        };
      }),

      redo: () => set(state => {
        if (!state.activeDocumentId) return state;
        const docId = state.activeDocumentId;
        const redoStack = state.redoStrokes[docId] || [];
        if (redoStack.length === 0) return state;
        const restored = redoStack[redoStack.length - 1];
        const docAnn = state.annotations[docId] || { strokes: [], textElements: [] };
        return {
          annotations: {
            ...state.annotations,
            [docId]: { ...docAnn, strokes: [...docAnn.strokes, restored] }
          },
          redoStrokes: {
            ...state.redoStrokes,
            [docId]: redoStack.slice(0, -1)
          }
        };
      }),
      
      translateStrokes: (docId, strokeIndices, dx, dy) => set(state => {
        const docAnn = state.annotations[docId];
        if (!docAnn) return state;
        const newStrokes = [...docAnn.strokes];
        strokeIndices.forEach(idx => {
          if (newStrokes[idx]) {
            newStrokes[idx] = {
              ...newStrokes[idx],
              points: newStrokes[idx].points.map(p => [p[0] + dx, p[1] + dy, p[2]])
            };
          }
        });
        return {
          annotations: {
            ...state.annotations,
            [docId]: { ...docAnn, strokes: newStrokes }
          }
        };
      }),

      setStrokes: (docId, strokesFn) => set(state => {
        const docAnn = state.annotations[docId] || { strokes: [], textElements: [] };
        const nextStrokes = strokesFn(docAnn.strokes);
        // Returning the same state object skips the notification entirely, so a drag
        // that erases nothing does not re-render every canvas.
        if (nextStrokes === docAnn.strokes) return state;
        return {
          annotations: {
            ...state.annotations,
            [docId]: { ...docAnn, strokes: nextStrokes }
          },
          redoStrokes: {
            ...state.redoStrokes,
            [docId]: []
          }
        };
      }),

      addTextElement: (docId, element) => set(state => {
        const docAnn = state.annotations[docId] || { strokes: [], textElements: [] };
        return {
          annotations: {
            ...state.annotations,
            [docId]: { ...docAnn, textElements: [...docAnn.textElements, element] }
          }
        };
      }),

      deleteTextElement: (docId, textId) => set(state => {
        const docAnn = state.annotations[docId] || { strokes: [], textElements: [] };
        return {
          annotations: {
            ...state.annotations,
            [docId]: { ...docAnn, textElements: docAnn.textElements.filter(te => te.id !== textId) }
          }
        };
      }),

      updateTextElementPosition: (docId, textId, x, y) => set(state => {
        const docAnn = state.annotations[docId] || { strokes: [], textElements: [] };
        return {
          annotations: {
            ...state.annotations,
            [docId]: {
              ...docAnn,
              textElements: docAnn.textElements.map(te => te.id === textId ? { ...te, x, y } : te)
            }
          }
        };
      }),

      setSmartNoteStatus: (docId, section, status, content) => set(state => {
        const docAnn = state.annotations[docId] || { strokes: [], textElements: [] };
        const sn = docAnn.smartNotes || {};
        const existingContent = sn[section]?.content || '';
        return {
          annotations: {
            ...state.annotations,
            [docId]: {
              ...docAnn,
              smartNotes: {
                ...sn,
                [section]: { status, content: content !== undefined ? content : existingContent }
              }
            }
          }
        };
      }),

      updateTextElement: (docId, textId, text) => set(state => {
        const docAnn = state.annotations[docId] || { strokes: [], textElements: [] };
        return {
          annotations: {
            ...state.annotations,
            [docId]: {
              ...docAnn,
              textElements: docAnn.textElements.map(te => te.id === textId ? { ...te, text } : te)
            }
          }
        };
      }),

      clearAnnotations: (docId) => set(state => {
        const docAnn = state.annotations[docId] || { strokes: [], textElements: [] };
        return {
          annotations: {
            ...state.annotations,
            [docId]: { ...docAnn, strokes: [], textElements: [] }
          }
        };
      }),

      addNotebook: (name, projectId, folderId, remotePath) => {
        const notebookId = `notebook-${Date.now()}`;
        const pageIds = Array.from({ length: 3 }, (_, i) => `${notebookId}-pg-${i + 1}`);
        const notebookFile: NoteFile = {
          id: notebookId,
          name: name.endsWith('.notebook') ? name : `${name}.notebook`,
          type: 'notebook',
          folderId: folderId || null,
          projectId: projectId || null,
          remotePath: remotePath || undefined,
          notebookPageIds: pageIds,
          notebookMeta: {
            pageWidth: 800,
            pageHeight: 1130,
            lineSpacing: 32,
            lineColor: '#d4d4d8',
            marginColor: '#ffcccc',
          },
        };
        set(state => ({
          files: [...state.files, notebookFile],
          activeDocumentId: pageIds[0],
          activeView: 'canvas',
          userStreak: {
            ...state.userStreak,
            totalNotesCreated: state.userStreak.totalNotesCreated + 1,
            lastActiveDate: new Date().toISOString().split('T')[0],
          }
        }));
        return notebookId;
      },

      addNotebookPage: (notebookId) => set(state => {
        const file = state.files.find(f => f.id === notebookId);
        if (!file || file.type !== 'notebook') return state;
        const pageNum = (file.notebookPageIds?.length || 0) + 1;
        const newPageId = `${notebookId}-pg-${pageNum}`;
        return {
          files: state.files.map(f =>
            f.id === notebookId ? { ...f, notebookPageIds: [...(f.notebookPageIds || []), newPageId] } : f
          )
        };
      }),

      deleteNotebookPage: (notebookId, pageId) => set(state => {
        const file = state.files.find(f => f.id === notebookId);
        if (!file || file.type !== 'notebook') return state;
        const newPageIds = (file.notebookPageIds || []).filter(id => id !== pageId);
        const newAnnotations = { ...state.annotations };
        delete newAnnotations[pageId];
        return {
          files: state.files.map(f =>
            f.id === notebookId ? { ...f, notebookPageIds: newPageIds } : f
          ),
          annotations: newAnnotations,
          activeDocumentId: state.activeDocumentId === pageId
            ? (newPageIds[0] || null)
            : state.activeDocumentId,
        };
      }),

      // New Productivity Actions Impl
      setActiveView: (view) => set({ activeView: view }),
      setSelectedProjectId: (id) => set({ selectedProjectId: id }),
      addProject: (project) => set(state => ({ projects: [...state.projects, project] })),
      updateReadingItem: (id, patch) => set(state => ({ readingList: state.readingList.map(r => r.id === id ? { ...r, ...patch } : r) })),
      removeReadingItem: (id) => set(state => ({ readingList: state.readingList.filter(r => r.id !== id) })),
      deleteProject: (id) => set(state => ({
        readingList: state.readingList.map(r => r.projectId === id ? { ...r, projectId: null } : r),
        projects: state.projects.filter(p => p.id !== id),
        kanbanTasks: state.kanbanTasks.filter(t => t.projectId !== id),
        files: state.files.map(f => f.projectId === id ? { ...f, projectId: null } : f),
        selectedProjectId: state.selectedProjectId === id ? null : state.selectedProjectId,
        activeView: state.selectedProjectId === id ? 'home' : state.activeView
      })),
      updateProject: (id, updated) => set(state => ({
        projects: state.projects.map(p => p.id === id ? { ...p, ...updated } : p)
      })),
      mergeJiraProjects: (incoming, host) => set(state => {
        const existingJiraMap = new Map(state.projects.filter(p => p.jiraKey).map(p => [p.jiraKey!.toUpperCase(), p]));
        const added: Project[] = [];
        const updatedProjects = state.projects.map(p => {
          if (p.jiraKey) {
            const match = incoming.find(jp => jp.key?.toUpperCase() === p.jiraKey?.toUpperCase());
            if (match) {
              return {
                ...p,
                name: p.name || match.name,
                jiraId: match.id,
                jiraUrl: host ? `https://${host}/browse/${match.key}` : p.jiraUrl,
                isJira: true,
              };
            }
          }
          return p;
        });

        for (const jp of incoming) {
          if (!existingJiraMap.has(jp.key?.toUpperCase())) {
            added.push({
              id: `proj-jira-${jp.key.toLowerCase()}`,
              name: jp.name,
              description: `Connected Jira Cloud Project (${jp.key}).`,
              color: 'sky',
              createdAt: new Date().toISOString(),
              jiraKey: jp.key,
              jiraId: jp.id,
              jiraUrl: host ? `https://${host}/browse/${jp.key}` : undefined,
              isJira: true,
            });
          }
        }

        const allProjects = [...updatedProjects, ...added];
        const jiraProjMap = new Map(
          allProjects
            .filter(p => p.jiraKey)
            .map(p => [p.jiraKey!.toUpperCase(), p.id])
        );

        // Normalize existing tasks to the matched project id
        const normalizedTasks = state.kanbanTasks.map(t => {
          const rawKey = t.projectId || (t.jiraKey ? t.jiraKey.split('-')[0] : '');
          const matchedProjId = (rawKey && jiraProjMap.get(rawKey.toUpperCase())) || t.projectId;
          return matchedProjId !== t.projectId ? { ...t, projectId: matchedProjId } : t;
        });

        return {
          projects: allProjects,
          kanbanTasks: normalizedTasks,
        };
      }),
      addKanbanTask: (task) => set(state => ({ kanbanTasks: [...state.kanbanTasks, task] })),
      updateKanbanTask: (id, updated) => set(state => {
        const nextTasks = state.kanbanTasks.map(t => t.id === id ? { ...t, ...updated } : t);
        const taskObj = state.kanbanTasks.find(t => t.id === id);
        let completedInc = 0;
        let streakUpdate = {};
        if (taskObj && taskObj.status !== 'done' && updated.status === 'done') {
          completedInc = 1;
          const today = new Date().toISOString().split('T')[0];
          streakUpdate = {
            streakCount: calculateNextStreak(state.userStreak.streakCount, state.userStreak.lastActiveDate, today),
            lastActiveDate: today
          };
        }
        return {
          kanbanTasks: nextTasks,
          userStreak: {
            ...state.userStreak,
            totalTasksCompleted: state.userStreak.totalTasksCompleted + completedInc,
            ...streakUpdate
          }
        };
      }),
      deleteKanbanTask: (id) => set(state => ({ kanbanTasks: state.kanbanTasks.filter(t => t.id !== id) })),
      mergeJiraTasks: (incoming) => set(state => {
        const jiraProjMap = new Map(
          state.projects
            .filter(p => p.jiraKey)
            .map(p => [p.jiraKey!.toUpperCase(), p.id])
        );

        const normalizeTask = (t: KanbanTask): KanbanTask => {
          const rawKey = t.projectId || (t.jiraKey ? t.jiraKey.split('-')[0] : '');
          const matchedProjId = (rawKey && jiraProjMap.get(rawKey.toUpperCase())) || t.projectId;
          return {
            ...t,
            projectId: matchedProjId,
          };
        };

        const normalizedIncoming = incoming.map(normalizeTask);
        const incomingKeySet = new Set(normalizedIncoming.map(t => t.jiraKey || t.id));
        const preserved = state.kanbanTasks
          .filter(t => !t.jiraKey && !incomingKeySet.has(t.id))
          .map(normalizeTask);

        return { kanbanTasks: [...normalizedIncoming, ...preserved] };
      }),
      addTaskComment: (taskId, comment) => set(state => ({
        kanbanTasks: state.kanbanTasks.map(t => {
          if (t.id === taskId || t.jiraKey === taskId) {
            return { ...t, comments: [...(t.comments || []), comment] };
          }
          return t;
        })
      })),
      addCalendarEvent: (event) => set(state => ({ calendarEvents: [...state.calendarEvents, event] })),
      updateCalendarEvent: (id, updated) => set(state => ({
        calendarEvents: state.calendarEvents.map(e => e.id === id ? { ...e, ...updated } : e)
      })),
      deleteCalendarEvent: (id) => set(state => ({ calendarEvents: state.calendarEvents.filter(e => e.id !== id) })),
      mergeExternalEvents: (incoming, source) => set(state => {
        const preserved = state.calendarEvents.filter(e => e.source !== source);
        return { calendarEvents: [...preserved, ...incoming] };
      }),
      addChatMessage: (id, message) => set(state => {
        const currentChat = state.chatHistory[id] || [];
        return {
          chatHistory: {
            ...state.chatHistory,
            [id]: [...currentChat, message]
          }
        };
      }),
      clearChatHistory: (id) => set(state => {
        const newHistory = { ...state.chatHistory };
        delete newHistory[id];
        return { chatHistory: newHistory };
      }),
      rotateBackground: () => set((state) => {
        const available = [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
        const currentIdx = parseInt(state.currentBackground.match(/bkg(\d+)/)?.[1] || '1');
        const options = available.filter(n => n !== currentIdx);
        const nextIdx = options[Math.floor(Math.random() * options.length)];
        return { currentBackground: `/bkg${nextIdx}.jpeg` };
      }),
      toggleTheme: () => set(state => ({ theme: state.theme === 'light' ? 'dark' : 'light' })),
      updateStreak: (updated) => set(state => ({ userStreak: { ...state.userStreak, ...updated } })),
      associateFileToProject: (fileId, projectId) => set(state => ({
        files: state.files.map(f => f.id === fileId ? { ...f, projectId } : f)
      })),
      setActiveMindMapId: (id) => set({ activeMindMapId: id }),
      addMindMapBoard: (board) => set(state => ({
        mindMapBoards: [...state.mindMapBoards, board],
        activeMindMapId: board.id,
      })),
      updateMindMapBoard: (id, updated) => set(state => ({
        mindMapBoards: state.mindMapBoards.map(b =>
          b.id === id ? { ...b, ...updated, updatedAt: new Date().toISOString() } : b
        ),
      })),
      deleteMindMapBoard: (id) => set(state => {
        const remaining = state.mindMapBoards.filter(b => b.id !== id);
        return {
          mindMapBoards: remaining,
          activeMindMapId: state.activeMindMapId === id ? (remaining[0]?.id || null) : state.activeMindMapId,
        };
      }),
}));

