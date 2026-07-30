import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { ChatPanel } from './chat-panel/chat-panel';
import { PreviewPanel } from './preview-panel/preview-panel';

@Component({
  selector: 'app-root',
  imports: [ChatPanel, PreviewPanel],
  templateUrl: './app.html',
  styleUrl: './app.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  protected readonly title = signal('Makable');
}
