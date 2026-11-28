// Resolve a finite view of scalar source cells. A writer uses the very address used by its reader.
import {isDeepStrictEqual as equal} from "node:util";
import Ajv from "ajv";
import schema from "../contracts/projection.schema.json" with {type:"json"};

export const profile="urn:gooi:editable-projection";
const validator=new Ajv({strict:false,addUsedSchema:false});
const validPlan=validator.compile(schema);
function requireThat(condition,message) {if(!condition) throw Error(message);}
function member(container,key) {
  requireThat(container!==null && typeof container==="object","Expected a container");
  requireThat(Array.isArray(container) ? Number.isSafeInteger(key) && key>=0 : typeof key==="string",
    "Path segment does not address this container");
}
function read(root,path) {
  for(const key of path) {
    member(root,key);
    requireThat(Object.hasOwn(root,key),"Missing source or view member: "+JSON.stringify(path));
    root=root[key];
  }
  return root;
}
function set(parent,key,value) {
  member(parent,key);
  Object.defineProperty(parent,key,{value,enumerable:true,configurable:true,writable:true});
}
function add(root,path,value) {
  const last=path.length-1;
  for(const [i,key] of path.entries()) {
    member(root,key);
    if(i===last) {
      requireThat(!Object.hasOwn(root,key),"Overlapping view addresses");
      set(root,key,value);
    } else {
      if(!Object.hasOwn(root,key)) set(root,key,typeof path[i+1]==="number"?[]:{});
      root=root[key];
    }
  }
}
function address(path,frame) {
  return path.map(segment=>{
    if(typeof segment==="string") return segment;
    const name=segment.index ?? segment.key;
    requireThat(frame.has(name),"Unbound coordinate: "+name);
    const {item,index}=frame.get(name);
    if(Object.hasOwn(segment,"index")) return index;
    const key=read(item,[segment.member]);
    requireThat(typeof key==="string","A computed member needs a string key");
    return key;
  });
}
function resolve(plan,source) {
  requireThat(validPlan(plan),"Invalid projection: "+validator.errorsText(validPlan.errors));
  requireThat(equal(source.contract,plan.source),"Incompatible source contract");
  const axes=new Map();
  for(const {name,path} of plan.axes) {
    const list=read(source,path);
    requireThat(!axes.has(name) && Array.isArray(list) && list.length>0,"Expected a distinct, populated source collection: "+name);
    axes.set(name,list);
  }
  const view={}, cells=[], writers=new Set();
  for(const binding of plan.bindings) {
    const check=validator.compile(binding.check);
    validator.removeSchema(binding.check);
    const frame=new Map();
    function visit(depth) {
      if(depth<binding.over.length) {
        const name=binding.over[depth], items=axes.get(name);
        requireThat(items,"Unknown collection: "+name);
        items.forEach((item,index)=>{frame.set(name,{index,item});visit(depth+1);});
        frame.delete(name);
        return;
      }
      requireThat(cells.length<32768,"Projection exceeds its cell limit");
      const path=address(binding.path,frame), destination=address(binding.view,frame);
      const value=read(source,path);
      requireThat(check(value),"Source value violates its constraint at "+JSON.stringify(path));
      if(binding.writable) {
        const key=JSON.stringify(path);
        requireThat(!writers.has(key),"Overlapping write addresses: "+key);
        writers.add(key);
      }
      add(view,destination,value);
      cells.push({destination,path,check,writable:binding.writable});
    }
    visit(0);
  }
  return {view,cells};
}
export function project(plan,source) {return resolve(plan,source).view;}
export function revise(plan,source,edit) {
  requireThat(edit!==null && typeof edit==="object" && !Array.isArray(edit),"Expected edited top-level members");
  const {view,cells}=resolve(plan,source);
  const wanted={...view,...edit}, next=structuredClone(source);
  for(const {destination,path,check,writable} of cells) {
    const value=read(wanted,destination);
    if(equal(value,read(view,destination))) continue;
    requireThat(writable,"Read-only field at "+JSON.stringify(destination));
    requireThat(check(value),"Edited value violates its constraint at "+JSON.stringify(destination));
    set(read(next,path.slice(0,-1)),path.at(-1),value);
  }
  // Also rejects extra members, shape changes and aliased reads made inconsistent by an edit.
  requireThat(equal(project(plan,next),wanted),"Edit cannot round-trip through this projection");
  return next;
}
