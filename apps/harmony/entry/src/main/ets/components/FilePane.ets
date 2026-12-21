import { common } from '@kit.AbilityKit';
import { picker, fileIo } from '@kit.CoreFileKit';
import {
  FileItem,
  FileRoot,
  FrameKind,
  MsgType,
  OutMetaFileUp,
  OutMsgFsUploadStart,
  formatBytes,
} from '../protocol/Protocol';
import { RemoteClient } from '../protocol/RemoteClient';
import { ThemeColors, getTheme } from '../theme/Theme';

@Component
export struct FilePane {
  @Prop roots: FileRoot[] = [];
  @Prop currentPath: string = '';
  @Prop parentPath: string = '';
  @Prop items: FileItem[] = [];
  @Prop loading: boolean = false;
  @Prop @Watch('onEditingPathChange') editingPath: string = '';
  @Prop @Watch('onEditingContentChange') editingContent: string = '';
  @Prop editingTruncated: boolean = false;
  @Prop isDark: boolean = false;
  private t(): ThemeColors { return getTheme(this.isDark); }
  client: RemoteClient | null = null;

  onCloseEditor: () => void = () => {};
  onToast: (msg: string) => void = () => {};

  @State modalKind: string = ''; // '' | 'mkdir' | 'rename' | 'delete'
  @State modalInput: string = '';
  @State modalTargetItem: FileItem | null = null;
  @State draftText: string = '';
  @State uploadPct: number = -1;
  @State selectedPaths: string[] = [];

  private isSelected(path: string): boolean {
    return this.selectedPaths.indexOf(path) >= 0;
  }

  private setSelected(path: string, checked: boolean): void {
    const next: string[] = [];
    let found = false;
    for (let i = 0; i < this.selectedPaths.length; i++) {
      if (this.selectedPaths[i] === path) {
        found = true;
        if (checked) {
          next.push(path);
        }
      } else {
        next.push(this.selectedPaths[i]);
      }
    }
    if (checked && !found) {
      next.push(path);
    }
    this.selectedPaths = next;
  }

  private zipSelected(): void {
    const paths = this.selectedPaths.length > 0
      ? this.selectedPaths
      : (this.currentPath.length > 0 ? [this.currentPath] : []);
    if (paths.length === 0) return;
    this.client?.requestFsZipDownload(paths);
    this.onToast(`正在打包 ${paths.length} 项`);
    this.selectedPaths = [];
  }

  aboutToAppear(): void {
    this.draftText = this.editingContent;
  }

  onEditingPathChange(): void {
    this.draftText = this.editingPath.length > 0 ? this.editingContent : '';
  }

  onEditingContentChange(): void {
    this.draftText = this.editingContent;
  }

  private sepFor(p: string): string {
    return p.indexOf('\\') >= 0 ? '\\' : '/';
  }

  private async pickAndUpload(): Promise<void> {
    if (!this.client || !this.currentPath) return;
    let f: fileIo.File | null = null;
    let acked = false;
    const transferId = `up-${Date.now()}`;
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const docPicker = new picker.DocumentViewPicker(ctx);
      const uris = await docPicker.select({ maxSelectNumber: 1 });
      if (!uris || uris.length === 0) return;

      const uri = uris[0];
      const slashIdx = uri.lastIndexOf('/');
      const rawName = slashIdx >= 0 ? uri.slice(slashIdx + 1) : 'upload.bin';
      let fileName = rawName;
      try {
        fileName = decodeURIComponent(rawName);
      } catch {
        fileName = rawName;
      }
      f = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
      const st = fileIo.statSync(f.fd);
      const total = st.size;
      const reqId = `us-${Date.now()}`;

      const startMsg: OutMsgFsUploadStart = {
        type: MsgType.FS_UPLOAD_START,
        reqId,
        transferId,
        dirPath: this.currentPath,
        fileName,
        total,
      };
      const ackPromise = this.client.waitForUploadAck(transferId, reqId, 5000);
      this.client.sendJson(startMsg);
      await ackPromise;
      acked = true;

      const chunkSize = 64 * 1024;
      const buf = new ArrayBuffer(chunkSize);
      let offset = 0;
      this.uploadPct = 0;
      const donePromise = this.client.waitForUploadDone(transferId, 20000);
      while (offset < total || total === 0) {
        const readLen = total === 0 ? 0 : fileIo.readSync(f.fd, buf, { offset, length: chunkSize });
        if (total > 0 && readLen <= 0) {
          throw new Error('读取本地文件提前结束');
        }
        offset += readLen;
        const done = total === 0 || offset >= total;
        const slice = new Uint8Array(buf.slice(0, readLen));
        const meta: OutMetaFileUp = { transferId, done };
        const sent = await this.client.sendBinaryAsync(FrameKind.FILE_UP, meta, slice);
        if (!sent) {
          throw new Error('上传数据发送失败');
        }
        this.uploadPct = total > 0 ? Math.min(99, Math.round((offset / total) * 100)) : 99;
        if (done) break;
      }
      await donePromise;
      this.uploadPct = -1;
    } catch {
      if (acked) {
        const cancelMeta: OutMetaFileUp = { transferId, done: false, cancel: true };
        this.client?.sendBinary(FrameKind.FILE_UP, cancelMeta, new Uint8Array(0));
      }
      this.uploadPct = -1;
      this.onToast('选择或上传文件失败');
    } finally {
      if (f !== null) {
        try {
          fileIo.closeSync(f);
        } catch {
          // Ignore close error
        }
      }
    }
  }

  private submitModal(): void {
    if (!this.client) return;
    if (this.modalKind === 'mkdir') {
      const name = this.modalInput.trim();
      if (name) {
        const sep = this.sepFor(this.currentPath);
        const target = this.currentPath.endsWith(sep)
          ? `${this.currentPath}${name}`
          : `${this.currentPath}${sep}${name}`;
        this.client.requestFsMkdir(target);
      }
    } else if (this.modalKind === 'rename' && this.modalTargetItem) {
      const nextName = this.modalInput.trim();
      if (nextName && nextName !== this.modalTargetItem.name) {
        const p = this.modalTargetItem.path;
        const sep = this.sepFor(p);
        const dir = p.slice(0, p.lastIndexOf(sep));
        this.client.requestFsRename(p, `${dir}${sep}${nextName}`);
      }
    } else if (this.modalKind === 'delete' && this.modalTargetItem) {
      this.client.requestFsDelete(this.modalTargetItem.path);
    }
    this.modalKind = '';
    this.modalInput = '';
    this.modalTargetItem = null;
  }

  build() {
    Stack() {
      Column() {
        Scroll() {
          Row({ space: 6 }) {
            ForEach(this.roots, (r: FileRoot) => {
              Button(r.name)
                .height(30)
                .fontSize(12)
                .backgroundColor(this.currentPath.startsWith(r.path) ? this.t().accentSoft : this.t().bgSubtle)
                .fontColor(this.currentPath.startsWith(r.path) ? this.t().accent : this.t().textMuted)
                .borderRadius(6)
                .onClick(() => {
                  this.selectedPaths = [];
                  this.client?.requestFsList(r.path);
                })
            }, (r: FileRoot) => r.path)
          }
          .padding({ left: 10, right: 10, top: 8, bottom: 8 })
        }
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
        .width('100%')
        .backgroundColor(this.t().bgSurface)

        Row({ space: 6 }) {
          if (this.parentPath.length > 0) {
            Button('上级')
              .height(30)
              .fontSize(12)
              .backgroundColor(this.t().bgSubtle)
              .fontColor(this.t().text)
              .borderRadius(6)
              .onClick(() => {
                this.selectedPaths = [];
                this.client?.requestFsList(this.parentPath);
              })
          }

          Text(this.currentPath || '加载中...')
            .fontSize(12)
            .fontColor(this.t().textMuted)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)

          Button('+ 目录')
            .height(30)
            .fontSize(12)
            .backgroundColor(this.t().bgSubtle)
            .fontColor(this.t().text)
            .borderRadius(6)
            .onClick(() => {
              this.modalKind = 'mkdir';
              this.modalInput = '';
              this.modalTargetItem = null;
            })

          Button(this.uploadPct >= 0 ? `${this.uploadPct}%` : '上传')
            .height(30)
            .fontSize(12)
            .backgroundColor(this.t().accent)
            .fontColor('#FFFFFF')
            .borderRadius(6)
            .onClick(() => {
              void this.pickAndUpload();
            })

          Button(this.selectedPaths.length > 0 ? `打包(${this.selectedPaths.length})` : '打包')
            .height(30)
            .fontSize(12)
            .backgroundColor(this.selectedPaths.length > 0 ? this.t().accentSoft : this.t().bgSubtle)
            .fontColor(this.selectedPaths.length > 0 ? this.t().accent : this.t().text)
            .borderRadius(6)
            .onClick(() => {
              this.zipSelected();
            })

          Button('刷新')
            .height(30)
            .fontSize(12)
            .backgroundColor(this.t().bgSubtle)
            .fontColor(this.t().text)
            .borderRadius(6)
            .onClick(() => {
              if (this.currentPath) {
                this.client?.requestFsList(this.currentPath);
              } else {
                this.client?.requestFsRoots();
              }
            })
        }
        .width('100%')
        .padding({ left: 10, right: 10, bottom: 8 })
        .backgroundColor(this.t().bgSurface)
        .border({ width: { bottom: 1 }, color: this.t().border })

        if (this.editingPath.length > 0) {
          Column({ space: 8 }) {
            Row({ space: 8 }) {
              Text(this.editingPath)
                .fontSize(12)
                .fontColor(this.t().accent)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .layoutWeight(1)

              if (!this.editingTruncated) {
                Button('保存')
                  .height(30)
                  .fontSize(12)
                  .backgroundColor(this.t().ok)
                  .fontColor('#FFFFFF')
                  .borderRadius(6)
                  .onClick(() => {
                    this.client?.requestFsWriteText(this.editingPath, this.draftText);
                  })
              }

              Button('关闭')
                .height(30)
                .fontSize(12)
                .backgroundColor(this.t().bgSubtle)
                .fontColor(this.t().text)
                .borderRadius(6)
                .onClick(() => {
                  this.onCloseEditor();
                })
            }
            .width('100%')

            TextArea({ text: this.editingContent })
              .layoutWeight(1)
              .width('100%')
              .fontSize(12)
              .fontFamily('monospace')
              .fontColor(this.t().text)
              .backgroundColor(this.t().bgInset)
              .borderRadius(8)
              .onChange((v: string) => {
                this.draftText = v;
              })
          }
          .width('100%')
          .layoutWeight(1)
          .padding(12)
          .backgroundColor(this.t().bgApp)
        } else if (this.loading) {
          Column({ space: 8 }) {
            LoadingProgress().width(32).height(32).color(this.t().accent)
            Text('正在读取目录...').fontSize(12).fontColor(this.t().textMuted)
          }
          .width('100%')
          .layoutWeight(1)
          .justifyContent(FlexAlign.Center)
          .backgroundColor(this.t().bgApp)
        } else {
          List({ space: 6 }) {
            ForEach(this.items, (item: FileItem) => {
              ListItem() {
                Row({ space: 8 }) {
                  Checkbox({ name: item.path, group: 'rd-files' })
                    .select(this.isSelected(item.path))
                    .selectedColor('#3B82F6')
                    .width(22)
                    .height(22)
                    .onChange((checked: boolean) => {
                      this.setSelected(item.path, checked);
                    })

                  Text(item.isDir ? '目录' : '文件')
                    .fontSize(10)
                    .fontColor(item.isDir ? this.t().accent : this.t().textMuted)
                    .backgroundColor(this.t().bgSubtle)
                    .padding({ left: 5, right: 5, top: 2, bottom: 2 })
                    .borderRadius(4)
                  Column({ space: 2 }) {
                    Text(item.name)
                      .fontSize(14)
                      .fontColor(this.t().text)
                      .maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
                    Text(item.isDir ? '文件夹' : formatBytes(item.size))
                      .fontSize(11)
                      .fontColor(this.t().textMuted)
                  }
                  .layoutWeight(1)
                  .alignItems(HorizontalAlign.Start)
                  .onClick(() => {
                    if (item.isDir) {
                      this.selectedPaths = [];
                      this.client?.requestFsList(item.path);
                    } else {
                      this.client?.requestFsReadText(item.path);
                    }
                  })

                  if (!item.isDir) {
                    Button('下载')
                      .height(28)
                      .fontSize(11)
                      .backgroundColor(this.t().bgSubtle)
                      .fontColor(this.t().text)
                      .borderRadius(6)
                      .onClick(() => {
                        this.client?.requestFsDownload(item.path);
                      })
                  }

                  Button('改名')
                    .height(28)
                    .fontSize(11)
                    .backgroundColor(this.t().bgSubtle)
                    .fontColor(this.t().text)
                    .borderRadius(6)
                    .onClick(() => {
                      this.modalKind = 'rename';
                      this.modalInput = item.name;
                      this.modalTargetItem = item;
                    })

                  Button('删')
                    .height(28)
                    .fontSize(11)
                    .backgroundColor(this.t().dangerBg)
                    .fontColor(this.t().danger)
                    .borderRadius(6)
                    .onClick(() => {
                      this.modalKind = 'delete';
                      this.modalTargetItem = item;
                    })
                }
                .width('100%')
                .padding(10)
                .backgroundColor(this.t().bgSurface)
                .borderRadius(8)
                .border({ width: 1, color: this.t().border })
              }
            }, (item: FileItem) => `${item.path}-${item.isDir}-${item.size}-${item.mtimeMs}`)
          }
          .width('100%')
          .layoutWeight(1)
          .padding(10)
          .backgroundColor(this.t().bgApp)
        }
      }
      .width('100%')
      .height('100%')

      if (this.modalKind.length > 0) {
        Column() {
          Column({ space: 12 }) {
            Text(
              this.modalKind === 'mkdir'
                ? '新建文件夹'
                : this.modalKind === 'rename'
                  ? '重命名'
                  : `确认删除 "${this.modalTargetItem?.name || ''}"？`
            )
              .fontSize(15)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.t().text)

            if (this.modalKind !== 'delete') {
              TextInput({ text: this.modalInput, placeholder: '请输入名称' })
                .height(40)
                .fontSize(14)
                .fontColor(this.t().text)
                .backgroundColor(this.t().bgInset)
                .borderRadius(8)
                .border({ width: 1, color: this.t().border })
                .onChange((val: string) => {
                  this.modalInput = val;
                })
            }

            Row({ space: 10 }) {
              Button('取消')
                .layoutWeight(1)
                .height(38)
                .backgroundColor(this.t().bgSubtle)
                .fontColor(this.t().textMuted)
                .borderRadius(8)
                .onClick(() => {
                  this.modalKind = '';
                })
              Button(this.modalKind === 'delete' ? '确认删除' : '确定')
                .layoutWeight(1)
                .height(38)
                .backgroundColor(this.modalKind === 'delete' ? this.t().danger : this.t().accent)
                .fontColor('#FFFFFF')
                .borderRadius(8)
                .onClick(() => {
                  this.submitModal();
                })
            }
            .width('100%')
          }
          .width('86%')
          .constraintSize({ maxWidth: 380 })
          .padding(16)
          .backgroundColor(this.t().bgSurface)
          .borderRadius(10)
          .border({ width: 1, color: this.t().borderStrong })
        }
        .width('100%')
        .height('100%')
        .backgroundColor('#AA000000')
        .justifyContent(FlexAlign.Center)
      }
    }
    .width('100%')
    .height('100%')
  }
}
