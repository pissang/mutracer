#include <SmApiCurves.h>
#include <SmBSplineCurve.h>
API int skin(int rows,int cols){
 if(rows<2 || cols<4 || rows*cols>16384)return -1;
 if(!b)SmApiCreateContext();
 delete b;
 b=new (*SmApiGetOrCreateContext()) SmBrep();
 s=nullptr;
 SmTArray<SmBSplineCurve*> profiles;
 int status=1;
 for(int i=0;i<rows;i++){
  SmTArray<SmPoint3d> controls;
  for(int j=0;j<cols;j++){
   auto* p=points+3*(i*cols+j);
   controls.Add(SmPoint3d(p[0],p[1],p[2]));
  }
  SmBSplineCurve* curve=nullptr;
  if(SmApiCreateCurve(controls,curve)!=SM_SUCCESS){status=-2;break;}
  profiles.Add(curve);
 }
 if(status==1&&SmApiCreateSkin(profiles,s)!=SM_SUCCESS)status=-3;
 for(ULONG i=0;i<profiles.GetSize();i++)delete profiles[i];
 return status;
}
