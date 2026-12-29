import { no8dLocale } from "./no8d_i18n.js";
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const TYPE = "MossPro41Status";
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
// Both PyTorch latent conversions use Python round (ties to even).
const round = x => x % 1 === 0.5 ? Math.floor(x / 2 + 0.5) * 2 : Math.round(x);
const list = raw => { try { const a = JSON.parse(raw); return Array.isArray(a) ? a : []; } catch { return []; } };

function summary(graph, sizeOf) {
    const node = id => graph.getNodeById(id);
    const get = (id, name = "value") => node(id)?.widgets?.find(w => w.name === name)?.value;
    const active = id => node(id)?.mode === 0;
    const auto = id => node(id)?.properties?.no8d_generate_auto_output ?? get(id,"auto_output") ?? true;
    const control = get(300), pose = get(221), fast = get(346), refine = get(240), upscale = get(239);
    const preset = node(346)?.properties?.moss42Preset ? get(346,"choice") : null;
    const fixed = preset === "急速预览" || preset === "快速抽卡";
    const steps = fixed ? 4 : clamp(get(259), 1, fast ? 4 : 10000);
    const pct = fixed ? (preset === "急速预览" ? 65 : 80) : clamp(get(304), 10, fast ? 80 : 400);
    const scale = pct / 100;
    const limited = (v, id, unit) => v + unit + (v === get(id) ? "" :
        "  ·  " + (fixed ? "固定档" : fast && get(id) > v ? "快速上限" : "范围限制") + "，原设 " + get(id) + unit);
    let size = "待确认";
    if (!control) {
        const match = String(get(192,"dimensions")).match(/(\d+)\s*[x×]\s*(\d+)/i);
        if (match) {
            const dims = match.slice(1).map(n => 16 * round(round(Math.floor(+n / 8) * scale) / 2));
            if (get(192,"invert")) dims.reverse();
            size = dims.join(" × ");
        }
    } else {
        const refs = list(get(322,"image_files"));
        const selected = [...(node(322)?._no8dImageLoaderSelected || [])].map(i => refs[i]).filter(Boolean);
        if (!selected.length && refs.length) selected.push(refs[0]);
        if (!selected.length) size = "请先载入参考图";
        else if (selected.length > 1) size = selected.length + " 张 · 逐图匹配";
        else if (get(322,"crop_multiple") && get(322,"crop_multiple") !== "none") size = "裁剪后按比例匹配";
        else {
            const dims = sizeOf(selected[0]);
            const side = (a,b) => Math.max(16,16 * round(64 * Math.sqrt(a/b * (scale*scale))));
            size = dims?.width && dims?.height ? side(dims.width,dims.height) + " × " + side(dims.height,dims.width) : "参考图尺寸待确认";
        }
    }
    const styles = list(get(316,"selected_styles"));
    // Match the gallery labels while retaining stable style IDs in the workflow.
    const catalog = node(316)?._no8dKreaStyleCatalog?.styles;
    const zh = no8dLocale() === "zh";
    const displayName = name => zh ? catalog?.find(item => item.name === name)?.name_zh || name : name;
    const style = !active(316) ? "已旁路" : get(316,"output_all") ? "全部风格" :
        get(316,"random_mode") ? "随机风格 · 运行时确定" : styles.length ? styles.map(displayName).join(" / ") :
        get(316,"selection_cleared") ? "未选择" : displayName(get(316,"style")) || "未选择";
    const loras = active(238) ? node(238).widgets.map(w=>w.value).filter(v =>
        v?.on && v.lora && v.lora !== "None" && Number(v.strength) !== 0) : [];
    const accel = active(237) && Number(get(237,"strength_model")) !== 0;
    const guided = control && active(pose ? 236 : 211) && (!pose || get(303)>0);
    const seed = get(195,"seed") ?? node(195)?.widgets?.[0]?.value;
    const seedText = ({"-1":"每次随机","-2":"每次递增","-3":"每次递减"})[seed] ?? ("固定 · " + (seed ?? "待确认"));
    const save = active(171) && auto(324) && (!refine || auto(245));
    const wait = !auto(324) ? "等 A 手动发送" : refine && !auto(245) ? "等 B 手动发送" : "";
    const switchRow = (label,on,note="") => [label,(on ? "已开启" : "关闭") + (note ? "  ·  "+note : ""),!!on];
    const mode = !control ? "纯文生图" : (pose ? "姿态 Pose" : "深度 Depth") + (get(301) ? " · 现成控制图" : " · 自动提取");
    return [
        ["生成模式",mode],preset ? ["生成档位",preset] : switchRow("快速抽卡", fast),["风格",style],
        ["底图 LoRA", (loras.length + Number(accel) + Number(guided))+" 个  ·  自选 "+loras.length+(accel?" + 加速":"")+(guided?" + 控制":"")],
        ["种子", seedText],["底图步数",limited(steps,259," 步")],["抽卡倍率",limited(pct,304,"%")],
        ["底图尺寸",size],switchRow("保构图精修",refine,refine ? clamp(get(260),1,10000)+" 步 · "+clamp(get(262),10,800)+"% · 重绘 "+clamp(get(261),1,100)+"%" : ""),
        switchRow("AI 放大",upscale,upscale?"×2":""),
        switchRow("自动保存",save,!active(171) ? "保存节点已停用" : wait),
        switchRow("CLIP 释放",active(356) && get(355))
    ];
}

app.registerExtension({
    name: "Moss.Pro41.Status",
    loadedGraphNode(node) {
        if (node.type !== "CustomCombo" || !node.properties?.moss42Preset) return;
        // Keep native combo serialization and its index, hide only option editors.
        for (const widget of node.widgets ?? []) {
            if (!/^option[0-9]+$/.test(widget.name)) continue;
            widget.hidden = true;
            widget.type = "hidden";
            widget.computeSize = () => [0, -4];
        }
        node.setSize([230, 78]);
    },
    registerCustomNodes() {
        const lg = globalThis.LiteGraph;
        const Base = globalThis.LGraphNode || lg?.LGraphNode;
        if (!Base || lg.registered_node_types?.[TYPE]) return;
        class Status extends Base {
            static title = "MOSS PRO 4.1    /    当前运行配置";
            constructor() {
                super(Status.title);
                this.isVirtualNode = true;
                this.serialize_widgets = false;
                const panel = document.createElement("div");
                panel.style.cssText = "width:100%;height:100%;background:#10212c;color:#f2fbff;padding:14px 18px;box-sizing:border-box;border-radius:10px;font:18px/1.4 'Microsoft YaHei',sans-serif;overflow:auto";
                const add = (parent,style,text="") => {
                    const el=document.createElement("div");
                    el.style.cssText=style;el.textContent=text;parent.append(el);return el;
                };
                this.heading=add(panel,"color:#70e4cf;font-weight:bold;letter-spacing:1px;padding:4px 0 10px","MOSS  4.1    /    下一次运行");
                this.rows=Array.from({length:12},(_,i)=>{
                    const row=add(panel,"display:grid;grid-template-columns:126px minmax(0,1fr);align-items:center;min-height:49px;border-top:1px solid "+([5,8].includes(i)?"#42747a":"#223b49"));
                    return [add(row,"color:#a3bbc9"),add(row,"font-weight:600;overflow:hidden;white-space:nowrap;text-overflow:ellipsis")];
                });
                add(panel,"font-size:15px;color:#9bb9c9;line-height:1.65;margin-top:10px","尺寸为底图，不含精修和放大。LoRA 按启用且非零的模型权重计数。手动发送沿用选中的历史图。");
                const w=this.addDOMWidget("moss_status","moss_status",panel,{serialize:false,hideOnZoom:false});
                w.serialize=false;
                w.computeLayoutSize=()=>({minWidth:470,minHeight:730,maxWidth:10000,maxHeight:10000});
                this.setSize([535,760]);
            }
            reference(ref) {
                if (ref.width && ref.height) return ref;
                const key=new URLSearchParams({filename:ref.name,subfolder:ref.subfolder||"",type:ref.type||"input"}).toString();
                if (key!==this.key) {
                    this.key=key;
                    const img=this.image=new Image();
                    img.src=api.apiURL("/view?"+key);
                }
                return {width:this.image.naturalWidth,height:this.image.naturalHeight};
            }
            refresh() {
                if (!this.graph || this.flags?.collapsed || !this.rows[0][0].isConnected) return;
                if (this.graph.getNodeById(346)?.properties?.moss42Preset)
                    this.heading.textContent="MOSS  4.2    /    下一次运行";
                const data=summary(this.graph,r=>this.reference(r));
                data.forEach(([name,text,on],i)=>{
                    const [label,value]=this.rows[i];
                    const display=on===undefined?text:"●  "+text;
                    if (value.textContent===display && label.textContent===name) return;
                    label.textContent=name; value.textContent=display; value.title=text;
                    value.style.color=on===undefined ? (i>=5&&i<=7?"#ffda99":"#f2fbff") : on?"#70e4b0":"#abb8ca";
                });
            }
            onAdded() {
                clearInterval(this.timer);
                this.timer=setInterval(()=>this.refresh(),300);
            }
            onRemoved() { clearInterval(this.timer); this.image=null;this.key=null; }
        }
        lg.registerNodeType(TYPE,Status);
        Status.category="Moss";
    }
});
