// Optional, read-only WebMCP discovery on the public Hyperfluid homepage.
if (typeof navigator.modelContext?.registerTool === 'function') {
  navigator.modelContext.registerTool({
    name: 'open_service',
    description: 'Open a service page for a consulting inquiry or 3D printing quote. Only navigates.',
    inputSchema: {
      type: 'object',
      properties: {service: {type: 'string', enum: ['consulting', 'printing']}},
      required: ['service'],
      additionalProperties: false
    },
    async execute({service}) {
      if (service !== 'consulting' && service !== 'printing') throw new Error('Unknown service');
      const path = '/' + service;
      location.assign(path);
      return {content: [{type: 'text', text: 'Opening ' + path}]};
    }
  });
}
