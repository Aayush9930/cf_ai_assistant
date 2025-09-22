// Durable Object for managing session state
export class SessionState {
    constructor(state, env) {
      this.state = state;
      this.env = env;
      this.sessions = new Map();
    }
  
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
  
      // WebSocket upgrade
      if (request.headers.get('Upgrade') === 'websocket') {
        return this.handleWebSocket(request);
      }
  
      // HTTP endpoints
      switch (path) {
        case '/get-state':
          return this.getState();
        case '/add-message':
          return this.addMessage(request);
        case '/update-tasks':
          return this.updateTasks(request);
        case '/update-preferences':
          return this.updatePreferences(request);
        case '/clear':
          return this.clearState();
        default:
          return new Response('Not found', { status: 404 });
      }
    }
  
    async getState() {
      const data = await this.state.storage.get(['history', 'tasks', 'preferences']) || {};
      
      return new Response(JSON.stringify({
        history: data.history || [],
        tasks: data.tasks || [],
        preferences: data.preferences || {},
        sessionStart: data.sessionStart || new Date().toISOString()
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }
  
    async addMessage(request) {
      const { userMessage, aiMessage } = await request.json();
      
      let history = await this.state.storage.get('history') || [];
      
      // Add messages to history
      history.push(userMessage);
      history.push(aiMessage);
      
      // Limit history size
      const maxHistory = parseInt(this.env.MAX_HISTORY) || 20;
      if (history.length > maxHistory * 2) {
        history = history.slice(-maxHistory * 2);
      }
      
      await this.state.storage.put('history', history);
      
      // Broadcast to WebSocket clients
      this.broadcast({
        type: 'message',
        data: { userMessage, aiMessage }
      });
      
      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }
  
    async updateTasks(request) {
      const { tasks } = await request.json();
      
      await this.state.storage.put('tasks', tasks);
      
      // Broadcast to WebSocket clients
      this.broadcast({
        type: 'tasks',
        data: tasks
      });
      
      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }
  
    async updatePreferences(request) {
      const preferences = await request.json();
      
      await this.state.storage.put('preferences', preferences);
      
      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }
  
    async clearState() {
      await this.state.storage.deleteAll();
      
      // Broadcast to WebSocket clients
      this.broadcast({
        type: 'clear',
        data: {}
      });
      
      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }
  
    async handleWebSocket(request) {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      
      this.state.acceptWebSocket(server);
      
      const clientId = crypto.randomUUID();
      this.sessions.set(clientId, server);
      
      server.addEventListener('message', async (event) => {
        try {
          const message = JSON.parse(event.data);
          
          // Handle different message types
          switch (message.type) {
            case 'ping':
              server.send(JSON.stringify({ type: 'pong' }));
              break;
            case 'get-state':
              const state = await this.getState();
              const stateData = await state.json();
              server.send(JSON.stringify({ type: 'state', data: stateData }));
              break;
            default:
              server.send(JSON.stringify({ type: 'error', message: 'Unknown message type' }));
          }
        } catch (error) {
          server.send(JSON.stringify({ type: 'error', message: error.message }));
        }
      });
      
      server.addEventListener('close', () => {
        this.sessions.delete(clientId);
      });
      
      server.addEventListener('error', (error) => {
        console.error('WebSocket error:', error);
        this.sessions.delete(clientId);
      });
      
      return new Response(null, {
        status: 101,
        webSocket: client,
      });
    }
  
    broadcast(message) {
      const messageStr = JSON.stringify(message);
      
      for (const [id, ws] of this.sessions) {
        try {
          ws.send(messageStr);
        } catch (error) {
          console.error(`Failed to send to client ${id}:`, error);
          this.sessions.delete(id);
        }
      }
    }
  }